import fs from "node:fs";
import path from "node:path";
import type { TaskRecord } from "../adapters/types.js";

interface TaskStoreFile {
  version: 1;
  tasks: Record<string, TaskRecord>;
}

export class TaskNotFoundError extends Error {
  constructor(taskId: string) {
    super(`Unknown task_id: "${taskId}".`);
    this.name = "TaskNotFoundError";
  }
}

export class TaskStore {
  private readonly filePath: string;
  private tasks = new Map<string, TaskRecord>();

  constructor(filePath: string) {
    this.filePath = path.resolve(filePath);
    this.load();
  }

  private load(): void {
    if (!fs.existsSync(this.filePath)) {
      return;
    }
    try {
      const raw = fs.readFileSync(this.filePath, "utf8");
      const parsed = JSON.parse(raw) as Partial<TaskStoreFile>;
      if (parsed.tasks && typeof parsed.tasks === "object") {
        for (const [taskId, record] of Object.entries(parsed.tasks)) {
          if (record && typeof record === "object") {
            this.tasks.set(taskId, record);
          }
        }
      }
    } catch {
      this.tasks.clear();
    }
  }

  private persist(): void {
    const dir = path.dirname(this.filePath);
    fs.mkdirSync(dir, { recursive: true });
    const payload: TaskStoreFile = {
      version: 1,
      tasks: Object.fromEntries(this.tasks.entries()),
    };
    const tmpPath = `${this.filePath}.tmp`;
    fs.writeFileSync(tmpPath, JSON.stringify(payload, null, 2), "utf8");
    fs.renameSync(tmpPath, this.filePath);
  }

  save(record: TaskRecord): void {
    this.tasks.set(record.taskId, record);
    this.persist();
  }

  get(taskId: string): TaskRecord | undefined {
    return this.tasks.get(taskId);
  }

  getOrThrow(taskId: string): TaskRecord {
    const record = this.tasks.get(taskId);
    if (!record) {
      throw new TaskNotFoundError(taskId);
    }
    return record;
  }

  list(): TaskRecord[] {
    return Array.from(this.tasks.values());
  }
}
