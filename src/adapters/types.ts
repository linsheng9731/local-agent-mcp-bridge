export type AgentType = "claude" | "codex" | "kiro" | "devin";

export type AdapterId = "t3code" | "devin";

export type TaskStatus = "running" | "waiting_approval" | "completed" | "failed" | "stopped";

export type ApprovalAction = "approve" | "reject";

export interface PendingApproval {
  requestId: string;
  kind: string;
  summary: string;
  details?: unknown;
  createdAt?: string;
}

export interface SpawnTaskInput {
  agent: AgentType;
  workspace: string;
  prompt: string;
  autoApprove: boolean;
}

export interface SpawnTaskResult {
  taskId: string;
  agent: AgentType;
  status: TaskStatus;
  externalId: string;
  uiUrl?: string;
}

export interface TaskStatusResult {
  taskId: string;
  agent: AgentType;
  status: TaskStatus;
  outputSummary: string;
  pendingApprovals?: PendingApproval[];
  uiUrl?: string;
  error?: string;
}

export interface TaskDiffResult {
  taskId: string;
  workspace: string;
  changedFiles: string[];
  diff: string;
  truncated?: boolean;
}

export interface TaskRecord {
  taskId: string;
  adapter: AdapterId;
  agent: AgentType;
  externalId: string;
  workspace: string;
  uiUrl?: string;
  createdAt: string;
}

export interface AgentAdapter {
  readonly id: AdapterId;
  readonly supportedAgents: readonly AgentType[];

  spawnTask(input: SpawnTaskInput): Promise<SpawnTaskResult>;

  getTaskStatus(record: TaskRecord, tailLines: number): Promise<TaskStatusResult>;

  sendTaskMessage(record: TaskRecord, message: string): Promise<{ ok: boolean; detail?: string }>;

  approveOrReject(
    record: TaskRecord,
    action: ApprovalAction,
    reason?: string,
  ): Promise<{ ok: boolean; resolvedCount: number; detail?: string }>;

  getTaskDiff(record: TaskRecord): Promise<TaskDiffResult>;

  stopTask(record: TaskRecord): Promise<{ ok: boolean; status: TaskStatus; detail?: string }>;
}

export class AdapterNotRegisteredError extends Error {
  constructor(agentOrId: string) {
    super(`No adapter is configured for "${agentOrId}".`);
    this.name = "AdapterNotRegisteredError";
  }
}

export class AdapterRegistry {
  private readonly byId = new Map<AdapterId, AgentAdapter>();
  private readonly byAgent = new Map<AgentType, AgentAdapter>();

  register(adapter: AgentAdapter): void {
    this.byId.set(adapter.id, adapter);
    for (const agent of adapter.supportedAgents) {
      this.byAgent.set(agent, adapter);
    }
  }

  getForAgent(agent: AgentType): AgentAdapter {
    const adapter = this.byAgent.get(agent);
    if (!adapter) {
      throw new AdapterNotRegisteredError(agent);
    }
    return adapter;
  }

  getById(id: AdapterId): AgentAdapter {
    const adapter = this.byId.get(id);
    if (!adapter) {
      throw new AdapterNotRegisteredError(id);
    }
    return adapter;
  }
}
