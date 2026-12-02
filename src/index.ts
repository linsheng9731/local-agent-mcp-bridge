import { DevinAdapter } from "./adapters/devin/adapter.js";
import { T3CodeAdapter } from "./adapters/t3code/adapter.js";
import { AdapterRegistry } from "./adapters/types.js";
import { loadConfig } from "./config.js";
import { createBridgeHttpServer } from "./http/app.js";
import { WorkspaceRegistry } from "./security/workspaces.js";
import { TaskStore } from "./store/taskStore.js";

function main() {
  const config = loadConfig();
  const workspaces = new WorkspaceRegistry(config.allowedWorkspaces);
  const taskStore = new TaskStore(config.taskStorePath);
  const adapters = new AdapterRegistry();

  const activeAdapters: string[] = [];
  let t3codeAdapter: T3CodeAdapter | null = null;

  if (config.t3codeToken) {
    t3codeAdapter = new T3CodeAdapter({
      baseUrl: config.t3codeBaseUrl,
      token: config.t3codeToken,
      claudeModel: config.t3codeClaudeModel,
      codexModel: config.t3codeCodexModel,
      kiroModel: config.t3codeKiroModel,
    });
    adapters.register(t3codeAdapter);
    activeAdapters.push("t3code(claude,codex,kiro)");
  }

  if (config.devinApiKey) {
    const devinAdapter = new DevinAdapter({
      apiKey: config.devinApiKey,
      baseUrl: config.devinApiBaseUrl,
    });
    adapters.register(devinAdapter);
    activeAdapters.push("devin");
  }

  const server = createBridgeHttpServer({
    authToken: config.mcpAuthToken,
    workspaces,
    adapters,
    taskStore,
  });

  server.listen(config.port, config.host, () => {
    console.log(
      `[local-agent-mcp-bridge] Listening on http://${config.host}:${config.port}/mcp ` +
        `(workspaces: ${workspaces.getAllowedRoots().length}, adapters: ${activeAdapters.join(", ") || "none"})`,
    );
  });

  const shutdown = (signal: string) => {
    console.log(`[local-agent-mcp-bridge] Received ${signal}, shutting down...`);
    t3codeAdapter?.close();
    server.close(() => process.exit(0));
  };

  process.on("SIGINT", () => shutdown("SIGINT"));
  process.on("SIGTERM", () => shutdown("SIGTERM"));
}

main();
