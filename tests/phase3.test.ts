import { execFileSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { afterEach, describe, expect, it } from "vitest";
import { WebSocketServer } from "ws";
import { DevinAdapter, mapDevinStatus } from "../src/adapters/devin/adapter.js";
import { T3CodeAdapter } from "../src/adapters/t3code/adapter.js";
import { AdapterRegistry } from "../src/adapters/types.js";
import { createBridgeHttpServer } from "../src/http/app.js";
import { WorkspaceRegistry } from "../src/security/workspaces.js";
import { TaskStore } from "../src/store/taskStore.js";

function createTempGitRepo(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  execFileSync("git", ["-C", dir, "init", "-q", "-b", "main"]);
  execFileSync("git", ["-C", dir, "config", "user.email", "test@example.com"]);
  execFileSync("git", ["-C", dir, "config", "user.name", "Test"]);
  fs.writeFileSync(path.join(dir, "hello.txt"), "initial\n");
  execFileSync("git", ["-C", dir, "add", "."]);
  execFileSync("git", ["-C", dir, "commit", "-q", "-m", "init"]);
  return dir;
}

async function readBody(req: http.IncomingMessage): Promise<any> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  const text = Buffer.concat(chunks).toString("utf8");
  return text ? JSON.parse(text) : undefined;
}

describe("Phase 3: T3CodeAdapter and DevinAdapter", () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop();
      if (fn) await fn();
    }
  });

  it("maps Devin API statuses to standard bridge statuses", () => {
    expect(mapDevinStatus("working")).toBe("running");
    expect(mapDevinStatus("running")).toBe("running");
    expect(mapDevinStatus("blocked")).toBe("waiting_approval");
    expect(mapDevinStatus("suspend_requested")).toBe("waiting_approval");
    expect(mapDevinStatus("finished")).toBe("completed");
    expect(mapDevinStatus("expired")).toBe("completed");
    expect(mapDevinStatus("exit")).toBe("stopped");
    expect(mapDevinStatus("error")).toBe("failed");
  });

  it("DevinAdapter handles full lifecycle over Devin REST API", async () => {
    const receivedMessages: string[] = [];
    let sessionStatus = "working";
    let deleteCalled = false;

    const mockDevin = http.createServer(async (req, res) => {
      if (req.headers.authorization !== "Bearer test-devin-key") {
        res.statusCode = 401;
        res.end("unauthorized");
        return;
      }

      const url = new URL(req.url || "/", "http://localhost");
      res.setHeader("Content-Type", "application/json");

      if (req.method === "POST" && url.pathname === "/v1/sessions") {
        const body = await readBody(req);
        expect(body.prompt).toContain("my-repo");
        res.end(
          JSON.stringify({
            session_id: "devin-abc123",
            url: "https://app.devin.ai/sessions/abc123",
          }),
        );
        return;
      }

      if (req.method === "GET" && url.pathname === "/v1/sessions/devin-abc123") {
        res.end(
          JSON.stringify({
            session_id: "devin-abc123",
            status_enum: sessionStatus,
            url: "https://app.devin.ai/sessions/abc123",
            pull_request: { url: "https://github.com/org/repo/pull/42" },
            messages: [
              { type: "devin_message", message: "Line 1\nLine 2\nNeed approval to deploy." },
            ],
          }),
        );
        return;
      }

      if (req.method === "POST" && url.pathname === "/v1/sessions/devin-abc123/message") {
        const body = await readBody(req);
        receivedMessages.push(body.message);
        res.end(JSON.stringify({ ok: true }));
        return;
      }

      if (req.method === "DELETE" && url.pathname === "/v1/sessions/devin-abc123") {
        deleteCalled = true;
        res.statusCode = 204;
        res.end();
        return;
      }

      res.statusCode = 404;
      res.end();
    });

    await new Promise<void>((resolve) => mockDevin.listen(0, "127.0.0.1", resolve));
    cleanups.push(() => new Promise<void>((resolve) => mockDevin.close(() => resolve())));
    const { port } = mockDevin.address() as AddressInfo;

    const adapter = new DevinAdapter({
      apiKey: "test-devin-key",
      baseUrl: `http://127.0.0.1:${port}`,
    });

    const spawned = await adapter.spawnTask({
      agent: "devin",
      workspace: "my-repo",
      prompt: "Fix the bug",
      autoApprove: false,
    });
    expect(spawned).toMatchObject({
      taskId: "devin-abc123",
      agent: "devin",
      status: "running",
      uiUrl: "https://app.devin.ai/sessions/abc123",
    });

    const record = {
      taskId: spawned.taskId,
      adapter: "devin" as const,
      agent: "devin" as const,
      externalId: spawned.externalId,
      workspace: "my-repo",
      uiUrl: spawned.uiUrl,
      createdAt: new Date().toISOString(),
    };

    sessionStatus = "blocked";
    const blockedStatus = await adapter.getTaskStatus(record, 50);
    expect(blockedStatus.status).toBe("waiting_approval");
    expect(blockedStatus.pendingApprovals).toHaveLength(1);
    expect(blockedStatus.outputSummary).toContain("https://github.com/org/repo/pull/42");

    await adapter.approveOrReject(record, "approve", "LGTM");
    expect(receivedMessages[0]).toContain("Approved");
    expect(receivedMessages[0]).toContain("LGTM");

    await adapter.sendTaskMessage(record, "Also add tests");
    expect(receivedMessages[1]).toBe("Also add tests");

    const diff = await adapter.getTaskDiff(record);
    expect(diff.diff).toContain("https://github.com/org/repo/pull/42");

    const stopRes = await adapter.stopTask(record);
    expect(deleteCalled).toBe(true);
    expect(stopRes.status).toBe("stopped");
  });

  it("T3CodeAdapter + MCP Server handle Claude & Codex lifecycle, approvals, diff, and stop", async () => {
    const repoDir = createTempGitRepo("bridge-t3-repo-");
    const storeDir = fs.mkdtempSync(path.join(os.tmpdir(), "bridge-t3-store-"));
    cleanups.push(() => fs.rmSync(repoDir, { recursive: true, force: true }));
    cleanups.push(() => fs.rmSync(storeDir, { recursive: true, force: true }));

    const projects: Array<{ id: string; title: string; workspaceRoot: string; deletedAt: null }> = [];
    const launchedCalls: any[] = [];
    const dispatchedCommands: any[] = [];

    let threadState: {
      runStatus: string;
      pendingApproval: boolean;
      assistantText: string;
    } = {
      runStatus: "running",
      pendingApproval: true,
      assistantText: "Working on echo hello...",
    };

    const mockT3 = http.createServer(async (req, res) => {
      if (req.headers.authorization !== "Bearer t3-secret") {
        res.statusCode = 401;
        res.end("unauthorized");
        return;
      }

      const url = new URL(req.url || "/", "http://localhost");
      res.setHeader("Content-Type", "application/json");

      if (req.method === "POST" && url.pathname === "/api/auth/websocket-ticket") {
        res.end(JSON.stringify({ ticket: "ticket-123" }));
        return;
      }

      if (req.method === "GET" && url.pathname === "/api/projects") {
        res.end(JSON.stringify({ projects }));
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/projects/mutate") {
        const body = await readBody(req);
        const proj = {
          id: body.projectId,
          title: body.title,
          workspaceRoot: body.workspaceRoot,
          deletedAt: null,
        };
        projects.push(proj);
        res.end(JSON.stringify(proj));
        return;
      }

      if (req.method === "GET" && url.pathname.startsWith("/api/orchestration/threads/")) {
        const threadId = decodeURIComponent(url.pathname.split("/").pop()!);
        res.end(
          JSON.stringify({
            snapshotSequence: 1,
            projection: {
              thread: { id: threadId, worktreePath: repoDir },
              runs: [{ id: "run-1", status: threadState.runStatus }],
              runtimeRequests: threadState.pendingApproval
                ? [
                    {
                      id: "req-approve-1",
                      kind: "command",
                      status: "pending",
                      createdAt: "2026-12-01T00:00:00Z",
                    },
                  ]
                : [],
              messages: [{ id: "msg-1", role: "assistant", text: threadState.assistantText }],
              turnItems: threadState.pendingApproval
                ? [
                    {
                      type: "approval_request",
                      requestId: "req-approve-1",
                      prompt: "Allow running `echo hello`?",
                    },
                  ]
                : [],
              checkpoints: [],
            },
          }),
        );
        return;
      }

      res.statusCode = 404;
      res.end();
    });

    const wss = new WebSocketServer({ server: mockT3, path: "/ws" });
    wss.on("connection", (ws, req) => {
      const url = new URL(req.url || "/", "http://localhost");
      if (url.searchParams.get("orchestrationProtocol") !== "2" || url.searchParams.get("wsTicket") !== "ticket-123") {
        ws.close(1008, "unauthorized");
        return;
      }

      ws.on("message", (data) => {
        const msg = JSON.parse(String(data));
        if (msg._tag !== "Request") return;

        let value: unknown = {};
        if (msg.tag === "server.getConfig") {
          value = {
            providers: [
              {
                instanceId: "claudeAgent",
                status: "ready",
                models: [{ slug: "claude-sonnet-4-6", isDefault: true }],
              },
              {
                instanceId: "codex",
                status: "ready",
                models: [{ slug: "gpt-5.3-codex", isDefault: true }],
              },
              {
                instanceId: "kiro",
                status: "ready",
                models: [{ slug: "default", isDefault: true }],
              },
            ],
          };
        } else if (msg.tag === "orchestration.launchThread") {
          launchedCalls.push(msg.payload);
          value = { threadId: `thread-${launchedCalls.length}` };
        } else if (msg.tag === "orchestration.dispatchCommand") {
          dispatchedCommands.push(msg.payload);
          if (msg.payload.type === "runtime-request.respond") {
            threadState.pendingApproval = false;
            threadState.runStatus = "completed";
            threadState.assistantText = "hello";
          } else if (msg.payload.type === "thread.stop") {
            threadState.runStatus = "interrupted";
          }
          value = { sequence: dispatchedCommands.length };
        }

        ws.send(
          JSON.stringify({
            _tag: "Exit",
            requestId: msg.id,
            exit: { _tag: "Success", value },
          }),
        );
      });
    });

    await new Promise<void>((resolve) => mockT3.listen(0, "127.0.0.1", resolve));
    cleanups.push(() => new Promise<void>((resolve) => wss.close(() => mockT3.close(() => resolve()))));
    const { port: t3Port } = mockT3.address() as AddressInfo;

    const t3Adapter = new T3CodeAdapter({
      baseUrl: `http://127.0.0.1:${t3Port}`,
      token: "t3-secret",
      claudeModel: "claude-sonnet-4-6",
      codexModel: "gpt-5.3-codex",
    });
    cleanups.push(() => t3Adapter.close());

    const adapters = new AdapterRegistry();
    adapters.register(t3Adapter);

    const bridge = createBridgeHttpServer({
      authToken: "bridge-token",
      workspaces: new WorkspaceRegistry([repoDir]),
      adapters,
      taskStore: new TaskStore(path.join(storeDir, "tasks.json")),
    });
    await new Promise<void>((resolve) => bridge.listen(0, "127.0.0.1", resolve));
    cleanups.push(() => new Promise<void>((resolve) => bridge.close(() => resolve())));
    const { port: bridgePort } = bridge.address() as AddressInfo;

    const client = new Client({ name: "e2e-client", version: "1.0.0" });
    const transport = new StreamableHTTPClientTransport(
      new URL(`http://127.0.0.1:${bridgePort}/mcp`),
      { requestInit: { headers: { Authorization: "Bearer bridge-token" } } },
    );
    await client.connect(transport);
    cleanups.push(() => client.close());

    // 1. Spawn Claude task
    const spawnClaude = await client.callTool({
      name: "spawn_agent_task",
      arguments: { agent: "claude", workspace: repoDir, prompt: "echo hello", auto_approve: false },
    });
    const claudeTask = JSON.parse((spawnClaude.content as Array<{ text: string }>)[0]!.text);
    expect(claudeTask).toMatchObject({ task_id: "thread-1", agent: "claude", status: "running" });
    expect(launchedCalls[0].modelSelection).toEqual({
      instanceId: "claudeAgent",
      model: "claude-sonnet-4-6",
    });
    expect(launchedCalls[0].runtimeMode).toBe("approval-required");

    // 2. Poll waiting_approval status
    const status1 = await client.callTool({
      name: "get_task_status",
      arguments: { task_id: "thread-1" },
    });
    const status1Json = JSON.parse((status1.content as Array<{ text: string }>)[0]!.text);
    expect(status1Json.status).toBe("waiting_approval");
    expect(status1Json.pending_approvals[0].summary).toContain("echo hello");

    // 3. Approve request
    const approveRes = await client.callTool({
      name: "approve_or_reject",
      arguments: { task_id: "thread-1", action: "approve", reason: "Safe command" },
    });
    const approveJson = JSON.parse((approveRes.content as Array<{ text: string }>)[0]!.text);
    expect(approveJson).toMatchObject({ ok: true, resolvedCount: 1 });
    expect(dispatchedCommands.at(-1)).toMatchObject({
      type: "runtime-request.respond",
      requestId: "req-approve-1",
      decision: "accept",
      feedback: "Safe command",
    });

    // 4. Modify file in repo and read get_task_diff
    fs.writeFileSync(path.join(repoDir, "hello.txt"), "initial\nhello world\n");
    const diffRes = await client.callTool({
      name: "get_task_diff",
      arguments: { task_id: "thread-1" },
    });
    const diffJson = JSON.parse((diffRes.content as Array<{ text: string }>)[0]!.text);
    expect(diffJson.changed_files).toContain("hello.txt");
    expect(diffJson.diff).toContain("+hello world");

    // 5. Spawn Codex task with auto_approve=true
    const spawnCodex = await client.callTool({
      name: "spawn_agent_task",
      arguments: { agent: "codex", workspace: repoDir, prompt: "Review code", auto_approve: true },
    });
    const codexTask = JSON.parse((spawnCodex.content as Array<{ text: string }>)[0]!.text);
    expect(codexTask).toMatchObject({ task_id: "thread-2", agent: "codex", status: "running" });
    expect(launchedCalls[1].modelSelection).toEqual({
      instanceId: "codex",
      model: "gpt-5.3-codex",
    });
    expect(launchedCalls[1].runtimeMode).toBe("full-access");

    // 6. Send follow-up message & stop task
    const msgRes = await client.callTool({
      name: "send_task_message",
      arguments: { task_id: "thread-2", message: "Focus on security" },
    });
    expect(JSON.parse((msgRes.content as Array<{ text: string }>)[0]!.text).ok).toBe(true);

    const stopRes = await client.callTool({
      name: "stop_task",
      arguments: { task_id: "thread-2" },
    });
    expect(JSON.parse((stopRes.content as Array<{ text: string }>)[0]!.text)).toMatchObject({
      ok: true,
      status: "stopped",
    });

    // 7. Spawn Kiro task
    const spawnKiro = await client.callTool({
      name: "spawn_agent_task",
      arguments: { agent: "kiro", workspace: repoDir, prompt: "Refactor helper", auto_approve: false },
    });
    const kiroTask = JSON.parse((spawnKiro.content as Array<{ text: string }>)[0]!.text);
    expect(kiroTask).toMatchObject({ task_id: "thread-3", agent: "kiro", status: "running" });
    expect(launchedCalls[2].modelSelection).toEqual({
      instanceId: "kiro",
      model: "default",
    });
    expect(launchedCalls[2].runtimeMode).toBe("approval-required");
  });
});
