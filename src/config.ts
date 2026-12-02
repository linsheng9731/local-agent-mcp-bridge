import path from "node:path";
import dotenv from "dotenv";

export interface BridgeConfig {
  port: number;
  host: string;
  mcpAuthToken: string;
  allowedWorkspaces: string[];
  t3codeBaseUrl: string;
  t3codeToken: string;
  t3codeClaudeModel: string;
  t3codeCodexModel: string;
  t3codeKiroModel: string;
  devinApiKey: string;
  devinApiBaseUrl: string;
  taskStorePath: string;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): BridgeConfig {
  if (env === process.env) {
    dotenv.config();
  }

  const portRaw = env.PORT?.trim() || "3847";
  const port = Number.parseInt(portRaw, 10);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`Invalid PORT: "${portRaw}". Expected an integer between 1 and 65535.`);
  }

  const host = env.HOST?.trim() || "127.0.0.1";

  const mcpAuthToken = env.MCP_AUTH_TOKEN?.trim() || "";
  if (!mcpAuthToken) {
    throw new Error("MCP_AUTH_TOKEN is required and must be non-empty.");
  }

  const allowedWorkspaces = (env.ALLOWED_WORKSPACES || "")
    .split(",")
    .map((entry) => entry.trim())
    .filter(Boolean)
    .map((entry) => path.resolve(entry));

  const t3codeBaseUrl = (env.T3CODE_BASE_URL?.trim() || "http://127.0.0.1:3773").replace(
    /\/+$/,
    "",
  );
  const t3codeToken = env.T3CODE_TOKEN?.trim() || "";
  const t3codeClaudeModel = env.T3CODE_CLAUDE_MODEL?.trim() || "claude-sonnet-4-6";
  const t3codeCodexModel = env.T3CODE_CODEX_MODEL?.trim() || "gpt-5.3-codex";
  const t3codeKiroModel = env.T3CODE_KIRO_MODEL?.trim() || "default";

  const devinApiKey = env.DEVIN_API_KEY?.trim() || "";
  const devinApiBaseUrl = (env.DEVIN_API_BASE_URL?.trim() || "https://api.devin.ai").replace(
    /\/+$/,
    "",
  );

  const taskStorePath = path.resolve(env.TASK_STORE_PATH?.trim() || "./data/tasks.json");

  return {
    port,
    host,
    mcpAuthToken,
    allowedWorkspaces,
    t3codeBaseUrl,
    t3codeToken,
    t3codeClaudeModel,
    t3codeCodexModel,
    t3codeKiroModel,
    devinApiKey,
    devinApiBaseUrl,
    taskStorePath,
  };
}
