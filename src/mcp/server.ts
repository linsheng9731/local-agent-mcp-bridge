import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { AdapterRegistry } from "../adapters/types.js";
import type { WorkspaceRegistry } from "../security/workspaces.js";
import type { TaskStore } from "../store/taskStore.js";

export interface McpServerDependencies {
  workspaces: WorkspaceRegistry;
  adapters: AdapterRegistry;
  taskStore: TaskStore;
}

function jsonTextResult(data: unknown) {
  return {
    content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }],
  };
}

function errorTextResult(error: unknown) {
  const message = error instanceof Error ? error.message : String(error);
  return {
    isError: true,
    content: [{ type: "text" as const, text: JSON.stringify({ error: message }, null, 2) }],
  };
}

export function createBridgeMcpServer(deps: McpServerDependencies): McpServer {
  const server = new McpServer({
    name: "local-agent-mcp-bridge",
    version: "0.1.0",
  });

  server.tool(
    "list_workspaces",
    "Return allowlisted local Git workspaces and their current branch/dirty status.",
    {},
    async () => {
      try {
        const workspaces = await deps.workspaces.listWorkspaces();
        return jsonTextResult({ workspaces });
      } catch (error) {
        return errorTextResult(error);
      }
    },
  );

  server.tool(
    "spawn_agent_task",
    "Create a new agent session/thread and dispatch a task asynchronously, returning task_id immediately.",
    {
      agent: z.enum(["claude", "codex", "kiro", "devin"]),
      workspace: z.string().min(1),
      prompt: z.string().min(1),
      auto_approve: z.boolean().optional().default(false),
    },
    async ({ agent, workspace, prompt, auto_approve }) => {
      try {
        const resolvedWorkspace =
          agent === "devin" ? workspace : deps.workspaces.resolveAllowedWorkspace(workspace);
        const adapter = deps.adapters.getForAgent(agent);
        const result = await adapter.spawnTask({
          agent,
          workspace: resolvedWorkspace,
          prompt,
          autoApprove: auto_approve,
        });

        deps.taskStore.save({
          taskId: result.taskId,
          adapter: adapter.id,
          agent: result.agent,
          externalId: result.externalId,
          workspace: resolvedWorkspace,
          ...(result.uiUrl ? { uiUrl: result.uiUrl } : {}),
          createdAt: new Date().toISOString(),
        });

        return jsonTextResult({
          task_id: result.taskId,
          agent: result.agent,
          status: result.status,
          ...(result.uiUrl ? { ui_url: result.uiUrl } : {}),
        });
      } catch (error) {
        return errorTextResult(error);
      }
    },
  );

  server.tool(
    "get_task_status",
    "Poll the current status, latest output summary, and any pending approval details for a task.",
    {
      task_id: z.string().min(1),
      tail_lines: z.number().int().min(1).max(1000).optional().default(50),
    },
    async ({ task_id, tail_lines }) => {
      try {
        const record = deps.taskStore.getOrThrow(task_id);
        const adapter = deps.adapters.getById(record.adapter);
        const status = await adapter.getTaskStatus(record, tail_lines);
        return jsonTextResult({
          task_id: status.taskId,
          agent: status.agent,
          status: status.status,
          output_summary: status.outputSummary,
          ...(status.pendingApprovals && status.pendingApprovals.length > 0
            ? { pending_approvals: status.pendingApprovals }
            : {}),
          ...(status.uiUrl ? { ui_url: status.uiUrl } : {}),
          ...(status.error ? { error: status.error } : {}),
        });
      } catch (error) {
        return errorTextResult(error);
      }
    },
  );

  server.tool(
    "send_task_message",
    "Send a follow-up or steering message to a running or waiting task.",
    {
      task_id: z.string().min(1),
      message: z.string().min(1),
    },
    async ({ task_id, message }) => {
      try {
        const record = deps.taskStore.getOrThrow(task_id);
        const adapter = deps.adapters.getById(record.adapter);
        const result = await adapter.sendTaskMessage(record, message);
        return jsonTextResult({
          task_id,
          ...result,
        });
      } catch (error) {
        return errorTextResult(error);
      }
    },
  );

  server.tool(
    "approve_or_reject",
    "Approve or reject pending approval requests for a task in waiting_approval status.",
    {
      task_id: z.string().min(1),
      action: z.enum(["approve", "reject"]),
      reason: z.string().optional(),
    },
    async ({ task_id, action, reason }) => {
      try {
        const record = deps.taskStore.getOrThrow(task_id);
        const adapter = deps.adapters.getById(record.adapter);
        const result = await adapter.approveOrReject(record, action, reason);
        return jsonTextResult({
          task_id,
          action,
          ...result,
        });
      } catch (error) {
        return errorTextResult(error);
      }
    },
  );

  server.tool(
    "get_task_diff",
    "Retrieve the git diff summary and changed file list produced by a task.",
    {
      task_id: z.string().min(1),
    },
    async ({ task_id }) => {
      try {
        const record = deps.taskStore.getOrThrow(task_id);
        const adapter = deps.adapters.getById(record.adapter);
        const diff = await adapter.getTaskDiff(record);
        return jsonTextResult({
          task_id: diff.taskId,
          workspace: diff.workspace,
          changed_files: diff.changedFiles,
          diff: diff.diff,
          ...(diff.truncated ? { truncated: true } : {}),
        });
      } catch (error) {
        return errorTextResult(error);
      }
    },
  );

  server.tool(
    "stop_task",
    "Force-stop a running task.",
    {
      task_id: z.string().min(1),
    },
    async ({ task_id }) => {
      try {
        const record = deps.taskStore.getOrThrow(task_id);
        const adapter = deps.adapters.getById(record.adapter);
        const result = await adapter.stopTask(record);
        return jsonTextResult({
          task_id,
          ...result,
        });
      } catch (error) {
        return errorTextResult(error);
      }
    },
  );

  return server;
}
