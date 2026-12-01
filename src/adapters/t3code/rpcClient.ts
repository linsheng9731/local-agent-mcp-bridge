export interface T3CodeClientOptions {
  baseUrl: string;
  token: string;
  requestTimeoutMs?: number;
}

interface PendingRpc {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

/**
 * Lightweight HTTP + WebSocket Effect-RPC JSON client for local T3 Code Server (Orchestration Protocol v2).
 */
export class T3CodeClient {
  private readonly baseUrl: string;
  private readonly token: string;
  private readonly requestTimeoutMs: number;
  private ws: WebSocket | null = null;
  private connectPromise: Promise<WebSocket> | null = null;
  private nextId = 1;
  private readonly pending = new Map<string, PendingRpc>();

  constructor(options: T3CodeClientOptions) {
    this.baseUrl = options.baseUrl.replace(/\/+$/, "");
    this.token = options.token;
    this.requestTimeoutMs = options.requestTimeoutMs ?? 30_000;
  }

  getBaseUrl(): string {
    return this.baseUrl;
  }

  async httpJson<T>(method: string, pathname: string, body?: unknown): Promise<T> {
    const res = await fetch(`${this.baseUrl}${pathname}`, {
      method,
      headers: {
        Authorization: `Bearer ${this.token}`,
        "x-t3-orchestration-protocol": "2",
        ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(this.requestTimeoutMs),
    });

    const text = await res.text();
    if (!res.ok) {
      throw new Error(`T3 Code HTTP ${res.status} ${method} ${pathname}: ${text}`);
    }
    return (text ? JSON.parse(text) : null) as T;
  }

  private async ensureSocket(): Promise<WebSocket> {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      return this.ws;
    }
    if (this.connectPromise) {
      return this.connectPromise;
    }

    this.connectPromise = (async () => {
      const { ticket } = await this.httpJson<{ ticket: string }>(
        "POST",
        "/api/auth/websocket-ticket",
      );
      const wsBase = this.baseUrl.replace(/^http/i, "ws");
      const wsUrl = `${wsBase}/ws?orchestrationProtocol=2&wsTicket=${encodeURIComponent(ticket)}`;

      const socket = new WebSocket(wsUrl);
      await new Promise<void>((resolve, reject) => {
        const timeout = setTimeout(() => {
          socket.close();
          reject(new Error(`Timed out connecting to T3 Code WebSocket at ${this.baseUrl}`));
        }, this.requestTimeoutMs);

        socket.addEventListener(
          "open",
          () => {
            clearTimeout(timeout);
            resolve();
          },
          { once: true },
        );
        socket.addEventListener(
          "error",
          () => {
            clearTimeout(timeout);
            reject(new Error(`Failed to open T3 Code WebSocket at ${this.baseUrl}`));
          },
          { once: true },
        );
      });

      socket.addEventListener("message", (event) => {
        this.handleMessage(String(event.data));
      });

      socket.addEventListener("close", () => {
        if (this.ws === socket) {
          this.ws = null;
        }
        this.failAllPending(new Error("T3 Code WebSocket connection closed."));
      });

      this.ws = socket;
      return socket;
    })();

    try {
      return await this.connectPromise;
    } finally {
      this.connectPromise = null;
    }
  }

  private handleMessage(raw: string): void {
    let msg: Record<string, unknown>;
    try {
      msg = JSON.parse(raw) as Record<string, unknown>;
    } catch {
      return;
    }

    if (msg._tag === "Exit") {
      const requestId = String(msg.requestId ?? "");
      const entry = this.pending.get(requestId);
      if (!entry) return;
      clearTimeout(entry.timer);
      this.pending.delete(requestId);

      const exit = msg.exit as { _tag?: string; value?: unknown; cause?: unknown } | undefined;
      if (exit?._tag === "Success") {
        entry.resolve(exit.value);
      } else {
        entry.reject(new Error(`T3 Code RPC failure: ${JSON.stringify(exit)}`));
      }
      return;
    }

    if (msg._tag === "Defect") {
      this.failAllPending(new Error(`T3 Code RPC defect: ${JSON.stringify(msg.defect)}`));
    }
  }

  private failAllPending(error: Error): void {
    for (const entry of this.pending.values()) {
      clearTimeout(entry.timer);
      entry.reject(error);
    }
    this.pending.clear();
  }

  async rpc<T>(tag: string, payload: unknown = {}): Promise<T> {
    const socket = await this.ensureSocket();
    const id = String(this.nextId++);

    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`T3 Code RPC "${tag}" timed out after ${this.requestTimeoutMs}ms.`));
      }, this.requestTimeoutMs);

      this.pending.set(id, {
        resolve: resolve as (value: unknown) => void,
        reject,
        timer,
      });

      try {
        socket.send(
          JSON.stringify({
            _tag: "Request",
            id,
            tag,
            payload,
            headers: [],
          }),
        );
      } catch (error) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
  }

  close(): void {
    if (this.ws) {
      const socket = this.ws;
      this.ws = null;
      socket.close();
    }
    this.failAllPending(new Error("T3 Code RPC client closed."));
  }
}
