import type {
  AgentAdapter,
  ApprovalAction,
  PendingApproval,
  SpawnTaskInput,
  SpawnTaskResult,
  TaskDiffResult,
  TaskRecord,
  TaskStatus,
  TaskStatusResult,
} from "../types.js";

export interface DevinAdapterOptions {
  apiKey: string;
  baseUrl?: string;
  requestTimeoutMs?: number;
}

interface DevinCreateSessionResponse {
  session_id: string;
  url?: string;
  is_new_session?: boolean;
}

interface DevinSessionMessage {
  type?: string;
  event_id?: string;
  message?: string;
  timestamp?: string;
}

interface DevinSessionDetail {
  session_id: string;
  status?: string;
  status_enum?: string;
  title?: string;
  url?: string;
  pull_request?: { url?: string } | null;
  structured_output?: unknown;
  messages?: DevinSessionMessage[];
}

function tailText(text: string, tailLines: number): string {
  const lines = text.split(/\r?\n/);
  if (lines.length <= tailLines) {
    return text.trim();
  }
  return lines.slice(-tailLines).join("\n").trim();
}

export function mapDevinStatus(rawStatus: string | undefined): TaskStatus {
  const normalized = (rawStatus || "").trim().toLowerCase();
  switch (normalized) {
    case "working":
    case "running":
    case "resuming":
    case "queued":
    case "starting":
      return "running";
    case "blocked":
    case "suspend_requested":
    case "suspend_requested_frontend":
      return "waiting_approval";
    case "finished":
    case "completed":
    case "expired":
      return "completed";
    case "exit":
    case "stopped":
    case "cancelled":
    case "terminated":
      return "stopped";
    case "error":
    case "failed":
      return "failed";
    default:
      return "running";
  }
}

export class DevinAdapter implements AgentAdapter {
  readonly id = "devin" as const;
  readonly supportedAgents = ["devin"] as const;

  private readonly apiKey: string;
  private readonly baseUrl: string;
  private readonly requestTimeoutMs: number;

  constructor(options: DevinAdapterOptions) {
    this.apiKey = options.apiKey;
    this.baseUrl = (options.baseUrl || "https://api.devin.ai").replace(/\/+$/, "");
    this.requestTimeoutMs = options.requestTimeoutMs ?? 30_000;
  }

  private async request<T>(method: string, pathname: string, body?: unknown): Promise<T> {
    const res = await fetch(`${this.baseUrl}${pathname}`, {
      method,
      headers: {
        Authorization: `Bearer ${this.apiKey}`,
        ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(this.requestTimeoutMs),
    });

    const text = await res.text();
    if (!res.ok) {
      throw new Error(`Devin API ${res.status} ${method} ${pathname}: ${text}`);
    }
    return (text ? JSON.parse(text) : null) as T;
  }

  async spawnTask(input: SpawnTaskInput): Promise<SpawnTaskResult> {
    const promptWithContext = input.workspace
      ? `Target workspace/repository: ${input.workspace}\n\n${input.prompt}`
      : input.prompt;

    const created = await this.request<DevinCreateSessionResponse>("POST", "/v1/sessions", {
      prompt: promptWithContext,
      idempotent: false,
    });

    const uiUrl =
      created.url || `https://app.devin.ai/sessions/${created.session_id.replace(/^devin-/, "")}`;

    return {
      taskId: created.session_id,
      agent: "devin",
      status: "running",
      externalId: created.session_id,
      uiUrl,
    };
  }

  async getTaskStatus(record: TaskRecord, tailLines: number): Promise<TaskStatusResult> {
    const detail = await this.request<DevinSessionDetail>(
      "GET",
      `/v1/sessions/${encodeURIComponent(record.externalId)}`,
    );

    const status = mapDevinStatus(detail.status_enum ?? detail.status);

    const devinMessages = (detail.messages ?? [])
      .filter((m) => m.message && (!m.type || m.type === "devin_message"))
      .map((m) => m.message as string);

    let outputSummary = "";
    if (devinMessages.length > 0) {
      outputSummary = tailText(devinMessages.join("\n\n"), tailLines);
    } else if (detail.structured_output !== undefined && detail.structured_output !== null) {
      outputSummary = tailText(JSON.stringify(detail.structured_output, null, 2), tailLines);
    }

    if (detail.pull_request?.url) {
      outputSummary = outputSummary
        ? `${outputSummary}\n\nPR: ${detail.pull_request.url}`
        : `PR: ${detail.pull_request.url}`;
    }

    const pendingApprovals: PendingApproval[] =
      status === "waiting_approval"
        ? [
            {
              requestId: record.externalId,
              kind: "devin_blocked",
              summary:
                devinMessages.at(-1) ||
                "Devin session is blocked waiting for input or approval. Reply via approve_or_reject or send_task_message.",
            },
          ]
        : [];

    const uiUrl = detail.url || record.uiUrl;

    return {
      taskId: record.taskId,
      agent: "devin",
      status,
      outputSummary,
      ...(pendingApprovals.length > 0 ? { pendingApprovals } : {}),
      ...(uiUrl ? { uiUrl } : {}),
    };
  }

  async sendTaskMessage(record: TaskRecord, message: string): Promise<{ ok: boolean; detail?: string }> {
    await this.request("POST", `/v1/sessions/${encodeURIComponent(record.externalId)}/message`, {
      message,
    });
    return { ok: true, detail: "Message sent to Devin session." };
  }

  async approveOrReject(
    record: TaskRecord,
    action: ApprovalAction,
    reason?: string,
  ): Promise<{ ok: boolean; resolvedCount: number; detail?: string }> {
    const baseText =
      action === "approve"
        ? "Approved. Please proceed with the requested action."
        : "Rejected. Do not proceed with the requested action.";
    const message = reason ? `${baseText}\nReason: ${reason}` : baseText;

    await this.sendTaskMessage(record, message);
    return {
      ok: true,
      resolvedCount: 1,
      detail: `Sent ${action} decision as message to Devin session.`,
    };
  }

  async getTaskDiff(record: TaskRecord): Promise<TaskDiffResult> {
    const detail = await this.request<DevinSessionDetail>(
      "GET",
      `/v1/sessions/${encodeURIComponent(record.externalId)}`,
    );

    const summaryParts: string[] = [];
    if (detail.pull_request?.url) {
      summaryParts.push(`Pull Request: ${detail.pull_request.url}`);
    }
    if (detail.structured_output !== undefined && detail.structured_output !== null) {
      summaryParts.push(`Structured Output:\n${JSON.stringify(detail.structured_output, null, 2)}`);
    }
    if (summaryParts.length === 0) {
      summaryParts.push(
        "Devin executes in a remote cloud VM; no local git diff is available. Check the session URL or PR for file changes.",
      );
    }

    return {
      taskId: record.taskId,
      workspace: record.workspace,
      changedFiles: [],
      diff: summaryParts.join("\n\n"),
    };
  }

  async stopTask(record: TaskRecord): Promise<{ ok: boolean; status: TaskStatus; detail?: string }> {
    const res = await fetch(
      `${this.baseUrl}/v1/sessions/${encodeURIComponent(record.externalId)}`,
      {
        method: "DELETE",
        headers: {
          Authorization: `Bearer ${this.apiKey}`,
        },
        signal: AbortSignal.timeout(this.requestTimeoutMs),
      },
    );

    if (res.ok) {
      return { ok: true, status: "stopped", detail: "Devin session terminated via DELETE." };
    }

    if (res.status === 404 || res.status === 405) {
      await this.sendTaskMessage(
        record,
        "Please stop working immediately and wrap up this session.",
      );
      return {
        ok: true,
        status: "stopped",
        detail: "Sent stop instruction message to Devin session.",
      };
    }

    const text = await res.text();
    throw new Error(`Devin API ${res.status} DELETE /v1/sessions/${record.externalId}: ${text}`);
  }
}
