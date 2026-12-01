import http, { type IncomingMessage, type ServerResponse } from "node:http";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { createBridgeMcpServer, type McpServerDependencies } from "../mcp/server.js";
import { requireBearerAuth } from "../security/auth.js";

export interface HttpBridgeOptions extends McpServerDependencies {
  authToken: string;
}

const MAX_BODY_BYTES = 2 * 1024 * 1024;

async function readJsonBody(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let totalBytes = 0;

  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    totalBytes += buf.length;
    if (totalBytes > MAX_BODY_BYTES) {
      throw new Error("Request body exceeds 2 MiB limit.");
    }
    chunks.push(buf);
  }

  if (chunks.length === 0) {
    return undefined;
  }

  const text = Buffer.concat(chunks).toString("utf8").trim();
  if (!text) {
    return undefined;
  }

  return JSON.parse(text);
}

function sendJson(res: ServerResponse, statusCode: number, body: unknown): void {
  res.statusCode = statusCode;
  res.setHeader("Content-Type", "application/json");
  res.end(JSON.stringify(body));
}

export function createBridgeHttpServer(options: HttpBridgeOptions): http.Server {
  return http.createServer(async (req, res) => {
    const url = new URL(req.url || "/", `http://${req.headers.host || "localhost"}`);

    if (url.pathname === "/health" && req.method === "GET") {
      sendJson(res, 200, { status: "ok", service: "local-agent-mcp-bridge" });
      return;
    }

    if (url.pathname !== "/mcp") {
      sendJson(res, 404, { error: "not_found", message: `Unknown route: ${url.pathname}` });
      return;
    }

    if (!requireBearerAuth(req, res, options.authToken)) {
      return;
    }

    if (req.method !== "POST") {
      res.setHeader("Allow", "POST");
      sendJson(res, 405, {
        jsonrpc: "2.0",
        error: {
          code: -32000,
          message: "Method not allowed. Use POST /mcp for stateless Streamable HTTP requests.",
        },
        id: null,
      });
      return;
    }

    let parsedBody: unknown;
    try {
      parsedBody = await readJsonBody(req);
    } catch (error) {
      sendJson(res, 400, {
        jsonrpc: "2.0",
        error: {
          code: -32700,
          message: error instanceof Error ? error.message : "Invalid JSON body",
        },
        id: null,
      });
      return;
    }

    const mcpServer = createBridgeMcpServer({
      workspaces: options.workspaces,
      adapters: options.adapters,
      taskStore: options.taskStore,
    });
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
    });

    res.on("close", () => {
      void transport.close();
      void mcpServer.close();
    });

    try {
      await mcpServer.connect(transport);
      await transport.handleRequest(req, res, parsedBody);
    } catch (error) {
      if (!res.headersSent) {
        sendJson(res, 500, {
          jsonrpc: "2.0",
          error: {
            code: -32603,
            message: error instanceof Error ? error.message : "Internal MCP server error",
          },
          id: null,
        });
      }
    }
  });
}
