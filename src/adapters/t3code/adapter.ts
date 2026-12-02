import { execFile } from "node:child_process";
import crypto from "node:crypto";
import path from "node:path";
import { promisify } from "node:util";
import type {
  AgentAdapter,
  AgentType,
  ApprovalAction,
  PendingApproval,
  SpawnTaskInput,
  SpawnTaskResult,
  TaskDiffResult,
  TaskRecord,
  TaskStatus,
  TaskStatusResult,
} from "../types.js";
import { T3CodeClient } from "./rpcClient.js";

const execFileAsync = promisify(execFile);

const MAX_DIFF_CHARS = 60_000;

export interface T3CodeAdapterOptions {
  baseUrl: string;
  token: string;
  claudeModel: string;
  codexModel: string;
  kiroModel?: string;
  requestTimeoutMs?: number;
}

interface T3ProviderConfig {
  provider?: string;
  instanceId?: string;
  status?: string;
  models?: Array<{ slug?: string; isDefault?: boolean }>;
}

interface T3Project {
  id: string;
  title: string;
  workspaceRoot: string;
  deletedAt: string | null;
}

interface T3RuntimeRequest {
  id: string;
  kind: string;
  status: string;
  createdAt?: string;
  nodeId?: string;
}

interface T3Run {
  id: string;
  status: string;
  failure?: { message?: string } | null;
}

interface T3Message {
  id: string;
  role: string;
  text: string;
  updatedAt?: string;
}

interface T3TurnItem {
  id?: string;
  type?: string;
  requestId?: string;
  prompt?: string;
  command?: string;
  title?: string;
  text?: string;
  details?: unknown;
}

interface T3ThreadProjection {
  thread: {
    id: string;
    worktreePath: string | null;
  };
  runs: T3Run[];
  runtimeRequests: T3RuntimeRequest[];
  messages: T3Message[];
  turnItems?: T3TurnItem[];
  checkpoints?: unknown[];
}

interface T3ThreadSnapshot {
  snapshotSequence: number;
  projection: T3ThreadProjection;
}

const ACTIVE_RUN_STATUSES = new Set(["preparing", "queued", "starting", "running", "waiting"]);
const STOPPED_RUN_STATUSES = new Set(["interrupted", "cancelled", "rolled_back"]);

function mapAgentToInstanceId(agent: AgentType): string {
  if (agent === "claude") return "claudeAgent";
  if (agent === "codex") return "codex";
  if (agent === "kiro") return "kiro";
  throw new Error(`T3CodeAdapter does not support agent "${agent}".`);
}

function tailText(text: string, tailLines: number): string {
  const lines = text.split(/\r?\n/);
  if (lines.length <= tailLines) {
    return text.trim();
  }
  return lines.slice(-tailLines).join("\n").trim();
}

function buildPendingApprovals(projection: T3ThreadProjection): PendingApproval[] {
  const pending = (projection.runtimeRequests ?? []).filter((r) => r.status === "pending");
  const approvalItems = (projection.turnItems ?? []).filter(
    (item) => item.type === "approval_request",
  );

  return pending.map((req) => {
    const matchedItem = approvalItems.find((item) => item.requestId === req.id);
    const summary =
      matchedItem?.prompt ||
      matchedItem?.command ||
      matchedItem?.title ||
      `Pending ${req.kind} approval request (${req.id})`;

    return {
      requestId: req.id,
      kind: req.kind,
      summary,
      ...(matchedItem?.details !== undefined ? { details: matchedItem.details } : {}),
      ...(req.createdAt ? { createdAt: req.createdAt } : {}),
    };
  });
}

function mapProjectionStatus(projection: T3ThreadProjection): {
  status: TaskStatus;
  pendingApprovals: PendingApproval[];
  error?: string;
} {
  const pendingApprovals = buildPendingApprovals(projection);
  if (pendingApprovals.length > 0) {
    return { status: "waiting_approval", pendingApprovals };
  }

  const latestRun = (projection.runs ?? []).at(-1);
  if (!latestRun) {
    return { status: "running", pendingApprovals: [] };
  }

  if (ACTIVE_RUN_STATUSES.has(latestRun.status)) {
    return { status: "running", pendingApprovals: [] };
  }
  if (latestRun.status === "completed") {
    return { status: "completed", pendingApprovals: [] };
  }
  if (latestRun.status === "failed") {
    return {
      status: "failed",
      pendingApprovals: [],
      ...(latestRun.failure?.message ? { error: latestRun.failure.message } : {}),
    };
  }
  if (STOPPED_RUN_STATUSES.has(latestRun.status)) {
    return { status: "stopped", pendingApprovals: [] };
  }

  return { status: "running", pendingApprovals: [] };
}

function extractChangedFilesFromDiff(diffText: string): string[] {
  const files = new Set<string>();
  for (const line of diffText.split(/\r?\n/)) {
    const match = /^\+\+\+\s+b\/(.+)$/.exec(line);
    if (match?.[1] && match[1] !== "/dev/null") {
      files.add(match[1]);
    }
  }
  return Array.from(files);
}

async function readLocalGitDiff(workspaceDir: string): Promise<{
  changedFiles: string[];
  diff: string;
}> {
  let diff = "";
  const changedFiles = new Set<string>();

  try {
    const { stdout: statusOut } = await execFileAsync(
      "git",
      ["-C", workspaceDir, "status", "--porcelain"],
      { timeout: 10_000 },
    );
    for (const line of statusOut.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      const filePart = line.slice(3).trim();
      if (filePart) changedFiles.add(filePart);
    }
  } catch {
    // Non-git or inaccessible directory; fall through
  }

  try {
    const { stdout: headDiff } = await execFileAsync(
      "git",
      ["-C", workspaceDir, "diff", "HEAD"],
      { timeout: 10_000, maxBuffer: 10 * 1024 * 1024 },
    );
    diff = headDiff;
  } catch {
    // Fallback for unborn HEAD (no commits yet)
    try {
      const { stdout: workingDiff } = await execFileAsync(
        "git",
        ["-C", workspaceDir, "diff"],
        { timeout: 10_000, maxBuffer: 10 * 1024 * 1024 },
      );
      diff = workingDiff;
    } catch {
      diff = "";
    }
  }

  for (const f of extractChangedFilesFromDiff(diff)) {
    changedFiles.add(f);
  }

  return {
    changedFiles: Array.from(changedFiles),
    diff,
  };
}

export class T3CodeAdapter implements AgentAdapter {
  readonly id = "t3code" as const;
  readonly supportedAgents = ["claude", "codex", "kiro"] as const;

  private readonly client: T3CodeClient;
  private readonly claudeModel: string;
  private readonly codexModel: string;
  private readonly kiroModel: string;

  constructor(options: T3CodeAdapterOptions) {
    this.client = new T3CodeClient({
      baseUrl: options.baseUrl,
      token: options.token,
      ...(options.requestTimeoutMs !== undefined
        ? { requestTimeoutMs: options.requestTimeoutMs }
        : {}),
    });
    this.claudeModel = options.claudeModel;
    this.codexModel = options.codexModel;
    this.kiroModel = options.kiroModel || "default";
  }

  close(): void {
    this.client.close();
  }

  private async resolveModelSelection(
    agent: AgentType,
  ): Promise<{ instanceId: string; model: string }> {
    const instanceId = mapAgentToInstanceId(agent);
    const fallbackModel =
      agent === "codex" ? this.codexModel : agent === "kiro" ? this.kiroModel : this.claudeModel;

    try {
      const config = await this.client.rpc<{ providers?: T3ProviderConfig[] }>(
        "server.getConfig",
        {},
      );
      const provider = (config.providers ?? []).find(
        (p) => (p.instanceId ?? p.provider) === instanceId,
      );
      const discoveredModel =
        provider?.models?.find((m) => m.isDefault)?.slug || provider?.models?.[0]?.slug;
      return {
        instanceId,
        model: discoveredModel || fallbackModel,
      };
    } catch {
      return { instanceId, model: fallbackModel };
    }
  }

  private async ensureProjectId(workspaceRoot: string): Promise<string> {
    const resolvedRoot = path.resolve(workspaceRoot);
    const snapshot = await this.client.httpJson<{ projects?: T3Project[] }>("GET", "/api/projects");
    const existing = (snapshot.projects ?? []).find(
      (p) => !p.deletedAt && path.resolve(p.workspaceRoot) === resolvedRoot,
    );
    if (existing) {
      return existing.id;
    }

    const created = await this.client.httpJson<T3Project>("POST", "/api/projects/mutate", {
      type: "project.create",
      commandId: crypto.randomUUID(),
      projectId: crypto.randomUUID(),
      title: path.basename(resolvedRoot) || "workspace",
      workspaceRoot: resolvedRoot,
    });
    return created.id;
  }

  async spawnTask(input: SpawnTaskInput): Promise<SpawnTaskResult> {
    const [projectId, modelSelection] = await Promise.all([
      this.ensureProjectId(input.workspace),
      this.resolveModelSelection(input.agent),
    ]);

    const title = input.prompt.trim().split(/\r?\n/)[0]?.slice(0, 80) || "MCP Bridge Task";

    const launched = await this.client.rpc<{ threadId: string }>("orchestration.launchThread", {
      commandId: crypto.randomUUID(),
      projectId,
      title,
      modelSelection,
      runtimeMode: input.autoApprove ? "full-access" : "approval-required",
      interactionMode: "default",
      workspaceStrategy: { type: "root" },
      initialMessage: {
        messageId: crypto.randomUUID(),
        text: input.prompt,
        attachments: [],
      },
    });

    return {
      taskId: launched.threadId,
      agent: input.agent,
      status: "running",
      externalId: launched.threadId,
      uiUrl: `${this.client.getBaseUrl()}/threads/${encodeURIComponent(launched.threadId)}`,
    };
  }

  async getTaskStatus(record: TaskRecord, tailLines: number): Promise<TaskStatusResult> {
    const snapshot = await this.client.httpJson<T3ThreadSnapshot>(
      "GET",
      `/api/orchestration/threads/${encodeURIComponent(record.externalId)}`,
    );

    const { status, pendingApprovals, error } = mapProjectionStatus(snapshot.projection);

    const assistantMessages = (snapshot.projection.messages ?? []).filter(
      (m) => m.role === "assistant" && m.text.trim().length > 0,
    );
    const combinedOutput = assistantMessages.map((m) => m.text).join("\n\n");
    const outputSummary = combinedOutput ? tailText(combinedOutput, tailLines) : "";

    return {
      taskId: record.taskId,
      agent: record.agent,
      status,
      outputSummary,
      ...(pendingApprovals.length > 0 ? { pendingApprovals } : {}),
      ...(record.uiUrl ? { uiUrl: record.uiUrl } : {}),
      ...(error ? { error } : {}),
    };
  }

  async sendTaskMessage(record: TaskRecord, message: string): Promise<{ ok: boolean; detail?: string }> {
    const snapshot = await this.client.httpJson<T3ThreadSnapshot>(
      "GET",
      `/api/orchestration/threads/${encodeURIComponent(record.externalId)}`,
    );

    const activeRun = (snapshot.projection.runs ?? []).find((r) => ACTIVE_RUN_STATUSES.has(r.status));
    const basePayload = {
      type: "message.dispatch",
      commandId: crypto.randomUUID(),
      threadId: record.externalId,
      messageId: crypto.randomUUID(),
      createdBy: "agent",
      creationSource: "mcp",
      text: message,
      attachments: [],
    };

    if (activeRun) {
      try {
        await this.client.rpc("orchestration.dispatchCommand", {
          ...basePayload,
          dispatchMode: { type: "steer_active", targetRunId: activeRun.id },
        });
        return { ok: true, detail: `Steered active run ${activeRun.id}` };
      } catch {
        await this.client.rpc("orchestration.dispatchCommand", {
          ...basePayload,
          commandId: crypto.randomUUID(),
          dispatchMode: { type: "queue_after_active" },
        });
        return { ok: true, detail: `Queued message after active run ${activeRun.id}` };
      }
    }

    await this.client.rpc("orchestration.dispatchCommand", {
      ...basePayload,
      dispatchMode: { type: "start_immediately" },
    });
    return { ok: true, detail: "Dispatched follow-up message" };
  }

  async approveOrReject(
    record: TaskRecord,
    action: ApprovalAction,
    reason?: string,
  ): Promise<{ ok: boolean; resolvedCount: number; detail?: string }> {
    const snapshot = await this.client.httpJson<T3ThreadSnapshot>(
      "GET",
      `/api/orchestration/threads/${encodeURIComponent(record.externalId)}`,
    );

    const pending = (snapshot.projection.runtimeRequests ?? []).filter(
      (r) => r.status === "pending",
    );
    if (pending.length === 0) {
      return {
        ok: false,
        resolvedCount: 0,
        detail: "No pending approval requests found for this thread.",
      };
    }

    const decision = action === "approve" ? "accept" : "decline";
    for (const req of pending) {
      await this.client.rpc("orchestration.dispatchCommand", {
        type: "runtime-request.respond",
        commandId: crypto.randomUUID(),
        threadId: record.externalId,
        requestId: req.id,
        decision,
        ...(reason ? { feedback: reason } : {}),
      });
    }

    return {
      ok: true,
      resolvedCount: pending.length,
      detail: `Responded "${decision}" to ${pending.length} pending request(s).`,
    };
  }

  async getTaskDiff(record: TaskRecord): Promise<TaskDiffResult> {
    let effectiveWorkspace = record.workspace;
    let checkpointCount = 0;

    try {
      const snapshot = await this.client.httpJson<T3ThreadSnapshot>(
        "GET",
        `/api/orchestration/threads/${encodeURIComponent(record.externalId)}`,
      );
      if (snapshot.projection.thread.worktreePath) {
        effectiveWorkspace = snapshot.projection.thread.worktreePath;
      }
      checkpointCount = snapshot.projection.checkpoints?.length ?? 0;
    } catch {
      // Fall back to recorded workspace path
    }

    let diff = "";
    let changedFiles: string[] = [];

    if (checkpointCount > 0) {
      try {
        const rpcDiff = await this.client.rpc<{ diff?: string }>(
          "orchestration.getFullThreadDiff",
          {
            threadId: record.externalId,
            toTurnCount: checkpointCount,
          },
        );
        if (rpcDiff?.diff && rpcDiff.diff.trim().length > 0) {
          diff = rpcDiff.diff;
          changedFiles = extractChangedFilesFromDiff(diff);
        }
      } catch {
        // Fall through to local git diff
      }
    }

    if (!diff) {
      const local = await readLocalGitDiff(effectiveWorkspace);
      diff = local.diff;
      changedFiles = local.changedFiles;
    }

    const truncated = diff.length > MAX_DIFF_CHARS;
    return {
      taskId: record.taskId,
      workspace: effectiveWorkspace,
      changedFiles,
      diff: truncated ? `${diff.slice(0, MAX_DIFF_CHARS)}\n\n[truncated]` : diff,
      ...(truncated ? { truncated: true } : {}),
    };
  }

  async stopTask(record: TaskRecord): Promise<{ ok: boolean; status: TaskStatus; detail?: string }> {
    try {
      await this.client.rpc("orchestration.dispatchCommand", {
        type: "thread.stop",
        commandId: crypto.randomUUID(),
        threadId: record.externalId,
        reason: "Stopped via local-agent-mcp-bridge",
      });
      return { ok: true, status: "stopped", detail: "Thread stopped via thread.stop" };
    } catch {
      await this.client.rpc("orchestration.forceStopThread", {
        threadId: record.externalId,
      });
      return { ok: true, status: "stopped", detail: "Thread stopped via forceStopThread" };
    }
  }
}
