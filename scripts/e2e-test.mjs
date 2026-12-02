#!/usr/bin/env node
/**
 * Phase 4 End-to-End MCP Client Test Script.
 *
 * Modes:
 *   1. Self-contained mock mode (default, or --mock):
 *      Spins up the real Bridge HTTP/MCP server + real T3CodeAdapter + real DevinAdapter
 *      against local mock T3 Code & Devin backends, then exercises every Phase 4 scenario
 *      through the official @modelcontextprotocol/sdk StreamableHTTPClientTransport.
 *
 *   2. Live mode (--live):
 *      Connects to a running Local-Agent-MCP-Bridge instance (local or via Tailscale):
 *        BRIDGE_URL=http://127.0.0.1:3847 \
 *        MCP_AUTH_TOKEN=your-token \
 *        WORKSPACE=/path/to/allowed/repo \
 *        node scripts/e2e-test.mjs --live [--claude] [--codex] [--devin] [--all]
 */

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { WebSocketServer } from "ws";

const args = new Set(process.argv.slice(2));
const isLive = args.has("--live");

function logStep(label, detail = "") {
  console.log(`[PASS] ${label}${detail ? ` — ${detail}` : ""}`);
}

async function parseToolJson(result) {
  const first = result.content?.[0];
  assert.ok(first && first.type === "text", "Expected text tool response");
  return JSON.parse(first.text);
}

async function readBody(req) {
  const chunks = [];
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  const text = Buffer.concat(chunks).toString("utf8");
  return text ? JSON.parse(text) : undefined;
}

async function checkUnauthorizedReturns401(mcpUrl) {
  const resNoAuth = await fetch(mcpUrl, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
  });
  assert.equal(resNoAuth.status, 401, `Expected 401 without token, got ${resNoAuth.status}`);

  const resWrongAuth = await fetch(mcpUrl, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: "Bearer intentionally-wrong-token",
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }),
  });
  assert.equal(resWrongAuth.status, 401, `Expected 401 with bad token, got ${resWrongAuth.status}`);
  logStep("Auth check", "Missing/invalid Bearer token rejected with HTTP 401");
}

async function connectMcpClient(mcpUrl, token) {
  const client = new Client({ name: "phase4-e2e-client", version: "1.0.0" });
  const transport = new StreamableHTTPClientTransport(new URL(mcpUrl), {
    requestInit: {
      headers: { Authorization: `Bearer ${token}` },
    },
  });
  await client.connect(transport);
  return client;
}

async function runMockE2E() {
  const { createBridgeHttpServer } = await import("../dist/http/app.js");
  const { AdapterRegistry } = await import("../dist/adapters/types.js");
  const { T3CodeAdapter } = await import("../dist/adapters/t3code/adapter.js");
  const { DevinAdapter } = await import("../dist/adapters/devin/adapter.js");
  const { WorkspaceRegistry } = await import("../dist/security/workspaces.js");
  const { TaskStore } = await import("../dist/store/taskStore.js");

  const cleanups = [];
  const repoDir = fs.mkdtempSync(path.join(os.tmpdir(), "bridge-e2e-repo-"));
  const forbiddenDir = fs.mkdtempSync(path.join(os.tmpdir(), "bridge-e2e-forbidden-"));
  const storeDir = fs.mkdtempSync(path.join(os.tmpdir(), "bridge-e2e-store-"));
  cleanups.push(() => fs.rmSync(repoDir, { recursive: true, force: true }));
  cleanups.push(() => fs.rmSync(forbiddenDir, { recursive: true, force: true }));
  cleanups.push(() => fs.rmSync(storeDir, { recursive: true, force: true }));

  execFileSync("git", ["-C", repoDir, "init", "-q", "-b", "main"]);
  execFileSync("git", ["-C", repoDir, "config", "user.email", "e2e@example.com"]);
  execFileSync("git", ["-C", repoDir, "config", "user.name", "E2E"]);
  fs.writeFileSync(path.join(repoDir, "app.ts"), 'export const greeting = "hello";\n');
  execFileSync("git", ["-C", repoDir, "add", "."]);
  execFileSync("git", ["-C", repoDir, "commit", "-q", "-m", "initial commit"]);

  // 1. Start mock T3 Code server
  const projects = [];
  const threads = new Map();
  let threadCounter = 0;

  const mockT3 = http.createServer(async (req, res) => {
    if (req.headers.authorization !== "Bearer mock-t3-token") {
      res.statusCode = 401;
      res.end("unauthorized");
      return;
    }
    const url = new URL(req.url || "/", "http://localhost");
    res.setHeader("Content-Type", "application/json");

    if (req.method === "POST" && url.pathname === "/api/auth/websocket-ticket") {
      res.end(JSON.stringify({ ticket: "e2e-ws-ticket" }));
      return;
    }
    if (req.method === "GET" && url.pathname === "/api/projects") {
      res.end(JSON.stringify({ projects }));
      return;
    }
    if (req.method === "POST" && url.pathname === "/api/projects/mutate") {
      const body = await readBody(req);
      const project = {
        id: body.projectId,
        title: body.title,
        workspaceRoot: body.workspaceRoot,
        deletedAt: null,
      };
      projects.push(project);
      res.end(JSON.stringify(project));
      return;
    }
    if (req.method === "GET" && url.pathname.startsWith("/api/orchestration/threads/")) {
      const threadId = decodeURIComponent(url.pathname.split("/").pop());
      const state = threads.get(threadId);
      if (!state) {
        res.statusCode = 404;
        res.end(JSON.stringify({ error: "thread not found" }));
        return;
      }
      res.end(
        JSON.stringify({
          snapshotSequence: 1,
          projection: {
            thread: { id: threadId, worktreePath: repoDir },
            runs: [{ id: "run-1", status: state.runStatus }],
            runtimeRequests: state.pendingApproval
              ? [{ id: "req-1", kind: "file_edit", status: "pending" }]
              : [],
            messages: [{ id: "msg-1", role: "assistant", text: state.output }],
            turnItems: state.pendingApproval
              ? [{ type: "approval_request", requestId: "req-1", prompt: "Edit app.ts?" }]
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
  wss.on("connection", (ws) => {
    ws.on("message", (raw) => {
      const msg = JSON.parse(String(raw));
      if (msg._tag !== "Request") return;
      let value = {};
      if (msg.tag === "server.getConfig") {
        value = {
          providers: [
            { instanceId: "claudeAgent", status: "ready", models: [{ slug: "claude-sonnet-4-6", isDefault: true }] },
            { instanceId: "codex", status: "ready", models: [{ slug: "gpt-5.3-codex", isDefault: true }] },
            { instanceId: "kiro", status: "ready", models: [{ slug: "default", isDefault: true }] },
          ],
        };
      } else if (msg.tag === "orchestration.launchThread") {
        const threadId = `t3-thread-${++threadCounter}`;
        const isClaude = msg.payload.modelSelection?.instanceId === "claudeAgent";
        threads.set(threadId, {
          provider: msg.payload.modelSelection?.instanceId,
          runStatus: "running",
          pendingApproval: isClaude && msg.payload.runtimeMode === "approval-required",
          output: isClaude ? "Waiting for approval to edit app.ts" : "Reviewing repository code...",
        });
        value = { threadId };
      } else if (msg.tag === "orchestration.dispatchCommand") {
        const state = threads.get(msg.payload.threadId);
        if (state && msg.payload.type === "runtime-request.respond") {
          state.pendingApproval = false;
          state.runStatus = "completed";
          state.output = "Updated app.ts greeting to hello from Claude.";
          fs.writeFileSync(path.join(repoDir, "app.ts"), 'export const greeting = "hello from Claude";\n');
        } else if (state && msg.payload.type === "message.dispatch") {
          state.output += `\nFollow-up received: ${msg.payload.text}`;
        } else if (state && msg.payload.type === "thread.stop") {
          state.runStatus = "interrupted";
        }
        value = { sequence: 1 };
      }
      ws.send(JSON.stringify({ _tag: "Exit", requestId: msg.id, exit: { _tag: "Success", value } }));
    });
  });

  await new Promise((resolve) => mockT3.listen(0, "127.0.0.1", resolve));
  cleanups.push(() => new Promise((resolve) => wss.close(() => mockT3.close(() => resolve()))));
  const t3Port = mockT3.address().port;

  // 2. Start mock Devin Cloud API server
  let devinStatus = "working";
  const mockDevin = http.createServer(async (req, res) => {
    if (req.headers.authorization !== "Bearer mock-devin-key") {
      res.statusCode = 401;
      res.end("unauthorized");
      return;
    }
    const url = new URL(req.url || "/", "http://localhost");
    res.setHeader("Content-Type", "application/json");
    if (req.method === "POST" && url.pathname === "/v1/sessions") {
      res.end(
        JSON.stringify({
          session_id: "devin-e2e-001",
          url: "https://app.devin.ai/sessions/e2e-001",
        }),
      );
      return;
    }
    if (req.method === "GET" && url.pathname === "/v1/sessions/devin-e2e-001") {
      res.end(
        JSON.stringify({
          session_id: "devin-e2e-001",
          status_enum: devinStatus,
          url: "https://app.devin.ai/sessions/e2e-001",
          messages: [{ type: "devin_message", message: "Analyzing task in cloud VM..." }],
        }),
      );
      return;
    }
    if (req.method === "POST" && url.pathname === "/v1/sessions/devin-e2e-001/message") {
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    if (req.method === "DELETE" && url.pathname === "/v1/sessions/devin-e2e-001") {
      devinStatus = "exit";
      res.statusCode = 204;
      res.end();
      return;
    }
    res.statusCode = 404;
    res.end();
  });

  await new Promise((resolve) => mockDevin.listen(0, "127.0.0.1", resolve));
  cleanups.push(() => new Promise((resolve) => mockDevin.close(() => resolve())));
  const devinPort = mockDevin.address().port;

  // 3. Start real Bridge server
  const t3Adapter = new T3CodeAdapter({
    baseUrl: `http://127.0.0.1:${t3Port}`,
    token: "mock-t3-token",
    claudeModel: "claude-sonnet-4-6",
    codexModel: "gpt-5.3-codex",
  });
  cleanups.push(() => t3Adapter.close());

  const devinAdapter = new DevinAdapter({
    apiKey: "mock-devin-key",
    baseUrl: `http://127.0.0.1:${devinPort}`,
  });

  const adapters = new AdapterRegistry();
  adapters.register(t3Adapter);
  adapters.register(devinAdapter);

  const bridge = createBridgeHttpServer({
    authToken: "e2e-bridge-token",
    workspaces: new WorkspaceRegistry([repoDir]),
    adapters,
    taskStore: new TaskStore(path.join(storeDir, "tasks.json")),
  });
  await new Promise((resolve) => bridge.listen(0, "127.0.0.1", resolve));
  cleanups.push(() => new Promise((resolve) => bridge.close(() => resolve())));
  const mcpUrl = `http://127.0.0.1:${bridge.address().port}/mcp`;

  try {
    // Scenario A: 401 unauthorized
    await checkUnauthorizedReturns401(mcpUrl);

    const client = await connectMcpClient(mcpUrl, "e2e-bridge-token");
    cleanups.push(() => client.close());

    // Scenario B: list_workspaces & allowlist rejection
    const wsRes = await parseToolJson(await client.callTool({ name: "list_workspaces", arguments: {} }));
    assert.equal(wsRes.workspaces.length, 1);
    assert.equal(wsRes.workspaces[0].isGitRepo, true);
    logStep("list_workspaces", `Found allowed Git repo on branch ${wsRes.workspaces[0].branch}`);

    const forbiddenRes = await client.callTool({
      name: "spawn_agent_task",
      arguments: { agent: "claude", workspace: forbiddenDir, prompt: "should be blocked" },
    });
    assert.equal(forbiddenRes.isError, true, "Expected allowlist error for forbidden directory");
    logStep("Workspace allowlist", "Forbidden directory access rejected");

    // Scenario C: Claude task -> waiting_approval -> approve -> diff
    const claudeTask = await parseToolJson(
      await client.callTool({
        name: "spawn_agent_task",
        arguments: {
          agent: "claude",
          workspace: repoDir,
          prompt: "Update greeting in app.ts",
          auto_approve: false,
        },
      }),
    );
    assert.equal(claudeTask.status, "running");

    const claudeStatus1 = await parseToolJson(
      await client.callTool({ name: "get_task_status", arguments: { task_id: claudeTask.task_id } }),
    );
    assert.equal(claudeStatus1.status, "waiting_approval");
    assert.equal(claudeStatus1.pending_approvals.length, 1);

    const approveOut = await parseToolJson(
      await client.callTool({
        name: "approve_or_reject",
        arguments: { task_id: claudeTask.task_id, action: "approve", reason: "Approved by E2E" },
      }),
    );
    assert.equal(approveOut.ok, true);

    const diffOut = await parseToolJson(
      await client.callTool({ name: "get_task_diff", arguments: { task_id: claudeTask.task_id } }),
    );
    assert.ok(diffOut.changed_files.includes("app.ts"));
    assert.ok(diffOut.diff.includes("hello from Claude"));
    logStep("Claude Code flow", "Spawn -> waiting_approval -> approve -> git diff verified");

    // Scenario D: Codex code review -> follow-up -> stop
    const codexTask = await parseToolJson(
      await client.callTool({
        name: "spawn_agent_task",
        arguments: {
          agent: "codex",
          workspace: repoDir,
          prompt: "Perform a quick code review of app.ts",
          auto_approve: true,
        },
      }),
    );
    assert.equal(codexTask.agent, "codex");

    const codexMsg = await parseToolJson(
      await client.callTool({
        name: "send_task_message",
        arguments: { task_id: codexTask.task_id, message: "Check error handling too" },
      }),
    );
    assert.equal(codexMsg.ok, true);

    const codexStop = await parseToolJson(
      await client.callTool({ name: "stop_task", arguments: { task_id: codexTask.task_id } }),
    );
    assert.equal(codexStop.status, "stopped");
    logStep("Codex flow", "Spawn -> follow-up message -> stop verified");

    // Scenario D2: Kiro task -> stop
    const kiroTask = await parseToolJson(
      await client.callTool({
        name: "spawn_agent_task",
        arguments: {
          agent: "kiro",
          workspace: repoDir,
          prompt: "Inspect app.ts with Kiro",
          auto_approve: false,
        },
      }),
    );
    assert.equal(kiroTask.agent, "kiro");
    const kiroStop = await parseToolJson(
      await client.callTool({ name: "stop_task", arguments: { task_id: kiroTask.task_id } }),
    );
    assert.equal(kiroStop.status, "stopped");
    logStep("Kiro flow", "Spawn -> stop verified");

    // Scenario E: Devin session -> status -> stop
    const devinTask = await parseToolJson(
      await client.callTool({
        name: "spawn_agent_task",
        arguments: {
          agent: "devin",
          workspace: "example/repo",
          prompt: "Audit dependencies",
        },
      }),
    );
    assert.equal(devinTask.task_id, "devin-e2e-001");

    const devinStatusRes = await parseToolJson(
      await client.callTool({ name: "get_task_status", arguments: { task_id: devinTask.task_id } }),
    );
    assert.equal(devinStatusRes.status, "running");

    const devinStop = await parseToolJson(
      await client.callTool({ name: "stop_task", arguments: { task_id: devinTask.task_id } }),
    );
    assert.equal(devinStop.status, "stopped");
    logStep("Devin flow", "Spawn -> status -> stop verified");

    console.log("\nAll Phase 4 E2E checks passed!");
  } finally {
    while (cleanups.length > 0) {
      const fn = cleanups.pop();
      if (fn) await fn();
    }
  }
}

async function runLiveE2E() {
  const baseUrl = (process.env.BRIDGE_URL || "http://127.0.0.1:3847").replace(/\/+$/, "");
  const token = process.env.MCP_AUTH_TOKEN;
  const workspace = process.env.WORKSPACE;
  assert.ok(token, "MCP_AUTH_TOKEN is required in --live mode");

  const mcpUrl = `${baseUrl}/mcp`;
  await checkUnauthorizedReturns401(mcpUrl);

  const client = await connectMcpClient(mcpUrl, token);
  try {
    const wsRes = await parseToolJson(await client.callTool({ name: "list_workspaces", arguments: {} }));
    logStep("list_workspaces", JSON.stringify(wsRes.workspaces.map((w) => w.path)));

    const forbidden = await client.callTool({
      name: "spawn_agent_task",
      arguments: { agent: "claude", workspace: "/etc", prompt: "blocked" },
    });
    assert.equal(forbidden.isError, true, "Expected /etc to be blocked by allowlist");
    logStep("Workspace allowlist", "/etc rejected as expected");

    const runAll = args.has("--all");
    if (runAll || args.has("--claude")) {
      assert.ok(workspace, "WORKSPACE env var is required for --claude");
      const task = await parseToolJson(
        await client.callTool({
          name: "spawn_agent_task",
          arguments: {
            agent: "claude",
            workspace,
            prompt: "Reply with 'hello from claude' without making destructive changes.",
            auto_approve: false,
          },
        }),
      );
      logStep("Live Claude spawn", JSON.stringify(task));
      const status = await parseToolJson(
        await client.callTool({ name: "get_task_status", arguments: { task_id: task.task_id } }),
      );
      logStep("Live Claude status", JSON.stringify({ status: status.status, ui_url: status.ui_url }));
    }

    if (runAll || args.has("--codex")) {
      assert.ok(workspace, "WORKSPACE env var is required for --codex");
      const task = await parseToolJson(
        await client.callTool({
          name: "spawn_agent_task",
          arguments: {
            agent: "codex",
            workspace,
            prompt: "Briefly summarize the repository structure.",
            auto_approve: true,
          },
        }),
      );
      logStep("Live Codex spawn", JSON.stringify(task));
      const status = await parseToolJson(
        await client.callTool({ name: "get_task_status", arguments: { task_id: task.task_id } }),
      );
      logStep("Live Codex status", JSON.stringify({ status: status.status, ui_url: status.ui_url }));
    }

    if (runAll || args.has("--kiro")) {
      assert.ok(workspace, "WORKSPACE env var is required for --kiro");
      const task = await parseToolJson(
        await client.callTool({
          name: "spawn_agent_task",
          arguments: {
            agent: "kiro",
            workspace,
            prompt: "Briefly summarize the repository structure.",
            auto_approve: false,
          },
        }),
      );
      logStep("Live Kiro spawn", JSON.stringify(task));
      const status = await parseToolJson(
        await client.callTool({ name: "get_task_status", arguments: { task_id: task.task_id } }),
      );
      logStep("Live Kiro status", JSON.stringify({ status: status.status, ui_url: status.ui_url }));
    }

    if (runAll || args.has("--devin")) {
      const task = await parseToolJson(
        await client.callTool({
          name: "spawn_agent_task",
          arguments: {
            agent: "devin",
            workspace: workspace || "default",
            prompt: "Confirm connectivity and summarize readiness.",
          },
        }),
      );
      logStep("Live Devin spawn", JSON.stringify(task));
      const status = await parseToolJson(
        await client.callTool({ name: "get_task_status", arguments: { task_id: task.task_id } }),
      );
      logStep("Live Devin status", JSON.stringify({ status: status.status, ui_url: status.ui_url }));
    }
  } finally {
    await client.close();
  }
}

if (isLive) {
  await runLiveE2E();
} else {
  await runMockE2E();
}
