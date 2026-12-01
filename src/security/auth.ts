import crypto from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";

export function verifyBearerToken(authHeader: string | undefined, expectedToken: string): boolean {
  if (!authHeader || !expectedToken) {
    return false;
  }

  const match = /^Bearer\s+(.+)$/i.exec(authHeader.trim());
  if (!match?.[1]) {
    return false;
  }

  const provided = Buffer.from(match[1].trim(), "utf8");
  const expected = Buffer.from(expectedToken, "utf8");
  if (provided.length !== expected.length) {
    return false;
  }

  return crypto.timingSafeEqual(provided, expected);
}

export function requireBearerAuth(
  req: IncomingMessage,
  res: ServerResponse,
  expectedToken: string,
): boolean {
  const header = typeof req.headers.authorization === "string" ? req.headers.authorization : undefined;
  if (verifyBearerToken(header, expectedToken)) {
    return true;
  }

  res.statusCode = 401;
  res.setHeader("Content-Type", "application/json");
  res.setHeader("WWW-Authenticate", 'Bearer realm="local-agent-mcp-bridge"');
  res.end(
    JSON.stringify({
      error: "unauthorized",
      message: "Missing or invalid Bearer token.",
    }),
  );
  return false;
}
