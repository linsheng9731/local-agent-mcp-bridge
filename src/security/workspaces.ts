import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export interface WorkspaceInfo {
  name: string;
  path: string;
  exists: boolean;
  isGitRepo: boolean;
  branch: string | null;
  dirty: boolean;
}

export class WorkspaceAccessDeniedError extends Error {
  constructor(requested: string) {
    super(`Workspace "${requested}" is not in ALLOWED_WORKSPACES.`);
    this.name = "WorkspaceAccessDeniedError";
  }
}

function canonicalizePath(targetPath: string): string {
  const resolved = path.resolve(targetPath);
  try {
    return fs.realpathSync(resolved);
  } catch {
    return resolved;
  }
}

async function inspectGitStatus(
  workspacePath: string,
): Promise<{ isGitRepo: boolean; branch: string | null; dirty: boolean }> {
  try {
    await execFileAsync("git", ["-C", workspacePath, "rev-parse", "--is-inside-work-tree"], {
      timeout: 5_000,
    });
    let branch: string | null = null;
    try {
      const { stdout: symOut } = await execFileAsync(
        "git",
        ["-C", workspacePath, "symbolic-ref", "--short", "HEAD"],
        { timeout: 5_000 },
      );
      branch = symOut.trim() || null;
    } catch {
      const { stdout: revOut } = await execFileAsync(
        "git",
        ["-C", workspacePath, "rev-parse", "--abbrev-ref", "HEAD"],
        { timeout: 5_000 },
      );
      branch = revOut.trim() || null;
    }
    const { stdout: statusOut } = await execFileAsync(
      "git",
      ["-C", workspacePath, "status", "--porcelain"],
      { timeout: 5_000 },
    );
    return {
      isGitRepo: true,
      branch,
      dirty: statusOut.trim().length > 0,
    };
  } catch {
    return {
      isGitRepo: false,
      branch: null,
      dirty: false,
    };
  }
}

export class WorkspaceRegistry {
  private readonly allowedRoots: string[];

  constructor(allowedWorkspaces: string[]) {
    this.allowedRoots = allowedWorkspaces.map((entry) => canonicalizePath(entry));
  }

  getAllowedRoots(): readonly string[] {
    return this.allowedRoots;
  }

  /**
   * Resolves a workspace argument (either a full path or a unique directory basename)
   * against the ALLOWED_WORKSPACES whitelist. Throws WorkspaceAccessDeniedError if not allowed.
   */
  resolveAllowedWorkspace(requested: string): string {
    const trimmed = requested.trim();
    if (!trimmed) {
      throw new WorkspaceAccessDeniedError(requested);
    }

    // Allow matching by basename if it uniquely identifies one allowlisted root
    if (!trimmed.includes(path.sep) && !trimmed.includes("/") && !trimmed.includes("\\")) {
      const matches = this.allowedRoots.filter((root) => path.basename(root) === trimmed);
      if (matches.length === 1 && matches[0]) {
        return matches[0];
      }
      if (matches.length > 1) {
        throw new Error(
          `Workspace name "${trimmed}" is ambiguous. Specify the full path instead: ${matches.join(", ")}`,
        );
      }
    }

    const candidate = canonicalizePath(trimmed);
    const matchedRoot = this.allowedRoots.find(
      (root) => candidate === root || candidate.startsWith(`${root}${path.sep}`),
    );
    if (!matchedRoot) {
      throw new WorkspaceAccessDeniedError(requested);
    }

    return candidate;
  }

  async listWorkspaces(): Promise<WorkspaceInfo[]> {
    return Promise.all(
      this.allowedRoots.map(async (root) => {
        const exists = fs.existsSync(root) && fs.statSync(root).isDirectory();
        if (!exists) {
          return {
            name: path.basename(root),
            path: root,
            exists: false,
            isGitRepo: false,
            branch: null,
            dirty: false,
          };
        }

        const git = await inspectGitStatus(root);
        return {
          name: path.basename(root),
          path: root,
          exists: true,
          ...git,
        };
      }),
    );
  }
}
