#!/usr/bin/env node
/**
 * Phase 1 最小验证脚本：直接通过 HTTP + WebSocket Effect-RPC 驱动本地 T3 Code Server。
 *
 * 用法：
 *   T3CODE_BASE_URL=http://127.0.0.1:3773 \
 *   T3CODE_TOKEN=<t3 auth session issue --token-only> \
 *   node scripts/verify-t3code.mjs --workspace /path/to/repo --provider claudeAgent --prompt "Run echo hello"
 *
 * 参数（均可选）：
 *   --base-url   T3 Code 服务地址（默认 $T3CODE_BASE_URL 或 http://127.0.0.1:3773）
 *   --token      Bearer Token（默认 $T3CODE_TOKEN）
 *   --workspace  本地仓库路径（默认当前目录）
 *   --provider   Provider Instance ID（默认自动挑选已就绪的 claudeAgent / codex / 首个可用 provider）
 *   --model      模型名称（默认取 provider 的默认模型）
 *   --prompt     测试提示词（默认 "Run `echo hello` in the shell and reply with the output."）
 *   --auto-approve  若触发审批请求则自动通过（默认 false，遇审批打印详情并退出）
 *   --timeout-ms 轮询超时时间（默认 120000）
 */

import crypto from "node:crypto";
import path from "node:path";

function parseArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i++) {
    const key = argv[i];
    if (!key.startsWith("--")) continue;
    const name = key.slice(2);
    const next = argv[i + 1];
    if (!next || next.startsWith("--")) {
      args[name] = true;
    } else {
      args[name] = next;
      i++;
    }
  }
  return args;
}

class T3RpcClient {
  constructor(ws) {
    this.ws = ws;
    this.nextId = 1;
    this.pending = new Map();

    ws.addEventListener("message", (event) => {
      const msg = JSON.parse(String(event.data));
      if (msg._tag === "Exit") {
        const entry = this.pending.get(String(msg.requestId));
        if (!entry) return;
        this.pending.delete(String(msg.requestId));
        if (msg.exit?._tag === "Success") {
          entry.resolve(msg.exit.value);
        } else {
          entry.reject(new Error(`RPC failed: ${JSON.stringify(msg.exit)}`));
        }
      } else if (msg._tag === "Defect") {
        for (const entry of this.pending.values()) {
          entry.reject(new Error(`RPC defect: ${JSON.stringify(msg.defect)}`));
        }
        this.pending.clear();
      }
    });
  }

  request(tag, payload = {}) {
    const id = String(this.nextId++);
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(
        JSON.stringify({
          _tag: "Request",
          id,
          tag,
          payload,
          headers: [],
        }),
      );
    });
  }

  close() {
    this.ws.close();
  }
}

async function httpJson(baseUrl, token, method, pathname, body) {
  const res = await fetch(`${baseUrl}${pathname}`, {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      "x-t3-orchestration-protocol": "2",
      ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  if (!res.ok) {
    throw new Error(`HTTP ${res.status} ${method} ${pathname}: ${text}`);
  }
  return text ? JSON.parse(text) : null;
}

async function openWs(baseUrl, wsTicket) {
  const wsBase = baseUrl.replace(/^http/i, "ws");
  const wsUrl = `${wsBase}/ws?orchestrationProtocol=2&wsTicket=${encodeURIComponent(wsTicket)}`;
  const ws = new WebSocket(wsUrl);
  await new Promise((resolve, reject) => {
    ws.addEventListener("open", resolve, { once: true });
    ws.addEventListener("error", (err) => reject(new Error(`WebSocket error: ${err.message || err}`)), {
      once: true,
    });
  });
  return new T3RpcClient(ws);
}

function mapThreadStatus(projection) {
  const pendingRequests = (projection.runtimeRequests ?? []).filter((r) => r.status === "pending");
  if (pendingRequests.length > 0) {
    return { status: "waiting_approval", pendingRequests };
  }
  const latestRun = (projection.runs ?? []).at(-1);
  if (!latestRun) return { status: "running", pendingRequests: [] };
  switch (latestRun.status) {
    case "preparing":
    case "queued":
    case "starting":
    case "running":
    case "waiting":
      return { status: "running", pendingRequests: [] };
    case "completed":
      return { status: "completed", pendingRequests: [] };
    case "failed":
      return { status: "failed", pendingRequests: [] };
    case "interrupted":
    case "cancelled":
    case "rolled_back":
      return { status: "stopped", pendingRequests: [] };
    default:
      return { status: latestRun.status, pendingRequests: [] };
  }
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const baseUrl = String(args["base-url"] || process.env.T3CODE_BASE_URL || "http://127.0.0.1:3773").replace(
    /\/+$/,
    "",
  );
  const token = String(args.token || process.env.T3CODE_TOKEN || "");
  const workspaceRoot = path.resolve(String(args.workspace || process.cwd()));
  const prompt = String(args.prompt || "Run `echo hello` in the shell and reply with the output.");
  const autoApprove = Boolean(args["auto-approve"]);
  const timeoutMs = Number(args["timeout-ms"] || 120_000);

  if (!token) {
    console.error("Missing T3CODE_TOKEN. Run: t3 auth session issue --token-only");
    process.exit(1);
  }

  console.log(`[1/6] Checking T3 Code environment at ${baseUrl}...`);
  const descriptor = await fetch(`${baseUrl}/.well-known/t3/environment`).then((r) => r.json());
  console.log(
    `      Environment: id=${descriptor.environmentId ?? "unknown"} protocol=${descriptor.orchestrationProtocolVersion ?? "?"}`,
  );

  console.log("[2/6] Minting WebSocket ticket & connecting to /ws...");
  const { ticket } = await httpJson(baseUrl, token, "POST", "/api/auth/websocket-ticket");
  const rpc = await openWs(baseUrl, ticket);

  try {
    console.log("[3/6] Querying server.getConfig for providers...");
    const config = await rpc.request("server.getConfig", {});
    const providers = config.providers ?? [];
    console.log(
      "      Providers:",
      providers.map((p) => `${p.provider ?? p.instanceId}(${p.status})`).join(", ") || "(none)",
    );

    const requestedProvider = args.provider ? String(args.provider) : undefined;
    const chosenProvider =
      (requestedProvider &&
        providers.find((p) => (p.instanceId ?? p.provider) === requestedProvider)) ||
      providers.find((p) => p.status === "ready" && (p.instanceId ?? p.provider) === "claudeAgent") ||
      providers.find((p) => p.status === "ready" && (p.instanceId ?? p.provider) === "codex") ||
      providers.find((p) => p.status === "ready") ||
      providers[0];

    const instanceId = requestedProvider || chosenProvider?.instanceId || chosenProvider?.provider || "claudeAgent";
    const defaultModelForInstance = instanceId === "codex" ? "gpt-5.3-codex" : "claude-sonnet-4-6";
    const model =
      (args.model && String(args.model)) ||
      chosenProvider?.models?.find((m) => m.isDefault)?.slug ||
      chosenProvider?.models?.[0]?.slug ||
      defaultModelForInstance;
    console.log(`      Selected modelSelection: { instanceId: "${instanceId}", model: "${model}" }`);

    console.log(`[4/6] Ensuring project for workspace ${workspaceRoot}...`);
    const projectSnapshot = await httpJson(baseUrl, token, "GET", "/api/projects");
    let project = (projectSnapshot.projects ?? []).find(
      (p) => !p.deletedAt && path.resolve(p.workspaceRoot) === workspaceRoot,
    );
    if (!project) {
      project = await httpJson(baseUrl, token, "POST", "/api/projects/mutate", {
        type: "project.create",
        commandId: crypto.randomUUID(),
        projectId: crypto.randomUUID(),
        title: path.basename(workspaceRoot),
        workspaceRoot,
      });
      console.log(`      Created project: ${project.id}`);
    } else {
      console.log(`      Found existing project: ${project.id}`);
    }

    console.log("[5/6] Launching thread via orchestration.launchThread...");
    const launched = await rpc.request("orchestration.launchThread", {
      commandId: crypto.randomUUID(),
      projectId: project.id,
      title: "Bridge Phase 1 Verification",
      modelSelection: { instanceId, model },
      runtimeMode: autoApprove ? "full-access" : "approval-required",
      interactionMode: "default",
      workspaceStrategy: { type: "root" },
      initialMessage: {
        messageId: crypto.randomUUID(),
        text: prompt,
        attachments: [],
      },
    });
    const threadId = launched.threadId;
    console.log(`      Launched threadId=${threadId}`);

    if (args["smoke-only"]) {
      console.log("[6/6] --smoke-only set: stopping thread to verify thread.stop command...");
      await rpc.request("orchestration.dispatchCommand", {
        type: "thread.stop",
        commandId: crypto.randomUUID(),
        threadId,
        reason: "Phase 1 smoke test complete",
      });
      const snapshot = await httpJson(baseUrl, token, "GET", `/api/orchestration/threads/${threadId}`);
      console.log(`      Final status: ${mapThreadStatus(snapshot.projection).status}`);
      return;
    }

    console.log("[6/6] Polling GET /api/orchestration/threads/:threadId...");
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const snapshot = await httpJson(baseUrl, token, "GET", `/api/orchestration/threads/${threadId}`);
      const { status, pendingRequests } = mapThreadStatus(snapshot.projection);

      if (status === "waiting_approval") {
        console.log("      Pending approval requests:", JSON.stringify(pendingRequests, null, 2));
        if (autoApprove) {
          for (const req of pendingRequests) {
            await rpc.request("orchestration.dispatchCommand", {
              type: "runtime-request.respond",
              commandId: crypto.randomUUID(),
              threadId,
              requestId: req.id,
              decision: "accept",
            });
            console.log(`      Auto-approved request ${req.id}`);
          }
        } else {
          console.log("      Pass --auto-approve to approve automatically.");
          return;
        }
      } else if (status === "completed" || status === "failed" || status === "stopped") {
        const assistantMessages = (snapshot.projection.messages ?? []).filter(
          (m) => m.role === "assistant",
        );
        const lastMessage = assistantMessages.at(-1);
        console.log(`      Terminal status: ${status}`);
        if (lastMessage) {
          console.log("      Assistant reply:\n" + lastMessage.text);
        } else {
          const latestRun = (snapshot.projection.runs ?? []).at(-1);
          console.log("      Latest run:", JSON.stringify(latestRun, null, 2));
        }
        return;
      }

      await new Promise((r) => setTimeout(r, 1000));
    }

    console.log("      Timed out waiting for completion; stopping thread...");
    await rpc.request("orchestration.dispatchCommand", {
      type: "thread.stop",
      commandId: crypto.randomUUID(),
      threadId,
      reason: "Verification timeout",
    });
  } finally {
    rpc.close();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
