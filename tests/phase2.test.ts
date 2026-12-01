import { execFileSync } from "node:child_process";
import fs from "node:fs";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { afterEach, describe, expect, it } from "vitest";
import { AdapterRegistry, type AgentAdapter } from "../src/adapters/types.js";
import { loadConfig } from "../src/config.js";
import { createBridgeHttpServer } from "../src/http/app.js";
import { WorkspaceAccessDeniedError, WorkspaceRegistry } from "../src/security/workspaces.js";
import { TaskStore } from "../src/store/taskStore.js";

function createTempGitRepo(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  execFileSync("git", ["-C", dir, "init", "-q", "-b", "main"]);
  fs.writeFileSync(path.join(dir, "README.md"), "# test\n");
  return dir;
}

describe("Phase 2: Config, Security, and Streamable HTTP MCP Server", () => {
  const cleanupDirs: string[] = [];

  afterEach(() => {
    while (cleanupDirs.length > 0) {
      const dir = cleanupDirs.pop();
      if (dir) fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("validates config defaults and rejects missing MCP_AUTH_TOKEN", () => {
    expect(() => loadConfig({})).toThrow(/MCP_AUTH_TOKEN/);

    const cfg = loadConfig({
      MCP_AUTH_TOKEN: "secret-token",
      ALLOWED_WORKSPACES: "/tmp/a, /tmp/b",
    });
    expect(cfg.port).toBe(3847);
    expect(cfg.host).toBe("127.0.0.1");
    expect(cfg.t3codeBaseUrl).toBe("http://127.0.0.1:3773");
    expect(cfg.allowedWorkspaces).toEqual([path.resolve("/tmp/a"), path.resolve("/tmp/b")]);
  });

  it("enforces workspace allowlist and blocks traversal", async () => {
    const allowedRepo = createTempGitRepo("bridge-allowed-");
    const forbiddenRepo = createTempGitRepo("bridge-forbidden-");
    cleanupDirs.push(allowedRepo, forbiddenRepo);

    const registry = new WorkspaceRegistry([allowedRepo]);
    expect(registry.resolveAllowedWorkspace(allowedRepo)).toBe(fs.realpathSync(allowedRepo));
    expect(registry.resolveAllowedWorkspace(path.basename(allowedRepo))).toBe(
      fs.realpathSync(allowedRepo),
    );
    expect(() => registry.resolveAllowedWorkspace(forbiddenRepo)).toThrow(
      WorkspaceAccessDeniedError,
    );
    expect(() =>
      registry.resolveAllowedWorkspace(path.join(allowedRepo, "..", path.basename(forbiddenRepo))),
    ).toThrow(WorkspaceAccessDeniedError);

    const list = await registry.listWorkspaces();
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({
      name: path.basename(allowedRepo),
      exists: true,
      isGitRepo: true,
      branch: "main",
      dirty: true,
    });
  });

  it("rejects unauthorized /mcp requests with 401 and serves MCP tools with valid Bearer token", async () => {
    const allowedRepo = createTempGitRepo("bridge-mcp-repo-");
    const storeDir = fs.mkdtempSync(path.join(os.tmpdir(), "bridge-store-"));
    cleanupDirs.push(allowedRepo, storeDir);

    const storePath = path.join(storeDir, "tasks.json");
    const taskStore = new TaskStore(storePath);
    const workspaces = new WorkspaceRegistry([allowedRepo]);
    const adapters = new AdapterRegistry();

    const mockAdapter: AgentAdapter = {
      id: "t3code",
      supportedAgents: ["claude", "codex"],
      async spawnTask(input) {
        return {
          taskId: "t3-task-1",
          agent: input.agent,
          status: "running",
          externalId: "thread-1",
          uiUrl: "http://127.0.0.1:3773/threads/thread-1",
        };
      },
      async getTaskStatus(record) {
        return {
          taskId: record.taskId,
          agent: record.agent,
          status: "completed",
          outputSummary: "hello",
        };
      },
      async sendTaskMessage() {
        return { ok: true };
      },
      async approveOrReject() {
        return { ok: true, resolvedCount: 1 };
      },
      async getTaskDiff(record) {
        return {
          taskId: record.taskId,
          workspace: record.workspace,
          changedFiles: ["README.md"],
          diff: "+hello",
        };
      },
      async stopTask() {
        return { ok: true, status: "stopped" };
      },
    };
    adapters.register(mockAdapter);

    const server = createBridgeHttpServer({
      authToken: "top-secret",
      workspaces,
      adapters,
      taskStore,
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as AddressInfo;
    const baseUrl = `http://127.0.0.1:${port}`;

    try {
      const healthRes = await fetch(`${baseUrl}/health`);
      expect(healthRes.status).toBe(200);

      const noAuthRes = await fetch(`${baseUrl}/mcp`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
      });
      expect(noAuthRes.status).toBe(401);

      const wrongAuthRes = await fetch(`${baseUrl}/mcp`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: "Bearer wrong-token",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
      });
      expect(wrongAuthRes.status).toBe(401);

      const client = new Client({ name: "test-client", version: "1.0.0" });
      const transport = new StreamableHTTPClientTransport(new URL(`${baseUrl}/mcp`), {
        requestInit: {
          headers: {
            Authorization: "Bearer top-secret",
          },
        },
      });
      await client.connect(transport);

      const { tools } = await client.listTools();
      expect(tools.map((t) => t.name).sort()).toEqual([
        "approve_or_reject",
        "get_task_diff",
        "get_task_status",
        "list_workspaces",
        "send_task_message",
        "spawn_agent_task",
        "stop_task",
      ]);

      const wsRes = await client.callTool({ name: "list_workspaces", arguments: {} });
      const wsPayload = JSON.parse((wsRes.content as Array<{ text: string }>)[0]!.text);
      expect(wsPayload.workspaces).toHaveLength(1);
      expect(wsPayload.workspaces[0].branch).toBe("main");

      // Disallowed workspace is rejected
      const deniedRes = await client.callTool({
        name: "spawn_agent_task",
        arguments: { agent: "claude", workspace: "/etc", prompt: "hi" },
      });
      expect(deniedRes.isError).toBe(true);

      // Allowed workspace succeeds and persists to TaskStore
      const spawnRes = await client.callTool({
        name: "spawn_agent_task",
        arguments: { agent: "claude", workspace: allowedRepo, prompt: "echo hello" },
      });
      expect(spawnRes.isError).toBeFalsy();
      const spawnPayload = JSON.parse((spawnRes.content as Array<{ text: string }>)[0]!.text);
      expect(spawnPayload).toMatchObject({
        task_id: "t3-task-1",
        agent: "claude",
        status: "running",
      });

      const reloadedStore = new TaskStore(storePath);
      expect(reloadedStore.get("t3-task-1")?.externalId).toBe("thread-1");

      await client.close();
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
