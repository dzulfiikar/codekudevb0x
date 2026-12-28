import express, { Router, type ErrorRequestHandler, type NextFunction, type Request, type Response } from "express";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { createMcpServer } from "./mcp-server.js";
import { logMcpAudit } from "./mcp-audit.js";
import { validateHostAndOrigin } from "./mcp-guard.js";
import { findResourceRequiredScope, findToolRequiredScope, hasScope } from "./mcp-scopes.js";
import { mcpTokenService, type McpPrincipal } from "./mcp-token-service.js";

export const mcpRoutes = Router();

type McpLocals = { mcpPrincipal?: McpPrincipal };

function setMcpPrincipal(response: Response, principal: McpPrincipal): void {
  (response.locals as McpLocals).mcpPrincipal = principal;
}

function getMcpPrincipal(response: Response): McpPrincipal | undefined {
  return (response.locals as McpLocals).mcpPrincipal;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

const authMiddleware = async (request: Request, response: Response, next: NextFunction): Promise<void> => {
  const clientIp = request.ip || request.socket.remoteAddress || "unknown";
  const failureCheck = mcpTokenService.checkAuthFailureAllowed(clientIp);
  if (!failureCheck.allowed) {
    logMcpAudit({ event: "rate_limited", outcome: "denied", errorCode: "auth_failure_rate_limit" });
    if (failureCheck.retryAfterSeconds !== undefined) response.set("Retry-After", String(failureCheck.retryAfterSeconds));
    response.status(429).json({ message: "Too many failed authentication attempts" });
    return;
  }
  const authorization = request.headers.authorization;
  const token =
    typeof authorization === "string" && authorization.startsWith("Bearer ") ? authorization.slice("Bearer ".length).trim() : "";
  if (!token) {
    mcpTokenService.recordAuthFailure(clientIp);
    logMcpAudit({ event: "auth_failed", outcome: "denied", errorCode: "missing_bearer_token" });
    response.set("WWW-Authenticate", 'Bearer realm="codekudevb0x-mcp"');
    response.status(401).json({ message: "Missing or invalid Bearer token" });
    return;
  }
  let principal: McpPrincipal | null;
  try {
    principal = await mcpTokenService.authenticateBearer(token);
  } catch {
    logMcpAudit({ event: "auth_failed", outcome: "error", errorCode: "database_error" });
    response.status(503).json({ message: "Authentication service unavailable" });
    return;
  }
  if (principal === null) {
    mcpTokenService.recordAuthFailure(clientIp);
    logMcpAudit({ event: "auth_failed", outcome: "denied", errorCode: "invalid_token" });
    response.set("WWW-Authenticate", 'Bearer realm="codekudevb0x-mcp"');
    response.status(401).json({ message: "Invalid or expired MCP token" });
    return;
  }
  setMcpPrincipal(response, principal);
  next();
};

const requestRateLimitMiddleware = (request: Request, response: Response, next: NextFunction): void => {
  const principal = getMcpPrincipal(response);
  if (!principal) {
    response.status(401).json({ message: "Missing or invalid Bearer token" });
    return;
  }
  const limit = mcpTokenService.checkRequestRateLimit(principal.tokenId);
  if (!limit.allowed) {
    logMcpAudit({
      event: "rate_limited",
      outcome: "denied",
      tokenId: principal.tokenId,
      tokenName: principal.tokenName,
      errorCode: "token_rate_limit",
    });
    if (limit.retryAfterSeconds !== undefined) response.set("Retry-After", String(limit.retryAfterSeconds));
    response.status(429).json({ message: "Rate limit exceeded" });
    return;
  }
  next();
};

mcpRoutes.use(validateHostAndOrigin, authMiddleware, requestRateLimitMiddleware);

mcpRoutes.all("/", (request: Request, response: Response, next: NextFunction) => {
  if (request.method !== "POST") {
    response.set("Allow", "POST");
    response.status(405).json({ message: "Method not allowed. Use POST for stateless Streamable HTTP MCP." });
    return;
  }
  next();
});

mcpRoutes.use(express.json({ limit: "1mb" }));

function hasAcceptedMcpHeaders(request: Request): boolean {
  if (!request.is("application/json")) return false;
  const accept = (request.headers.accept ?? "").toLowerCase();
  return accept.includes("application/json") && accept.includes("text/event-stream");
}

function isValidJsonRpcId(id: unknown): id is string | number {
  return typeof id === "string" || (typeof id === "number" && Number.isFinite(id));
}

mcpRoutes.post("/", async (request: Request, response: Response) => {
  const principal = getMcpPrincipal(response);
  if (!principal) {
    response.status(401).json({ message: "Missing or invalid Bearer token" });
    return;
  }
  if (Array.isArray(request.body)) {
    logMcpAudit({
      event: "batch_rejected",
      outcome: "denied",
      tokenId: principal.tokenId,
      tokenName: principal.tokenName,
      errorCode: "batch_not_supported",
    });
    response.status(400).json({ jsonrpc: "2.0", id: null, error: { code: -32600, message: "Batch requests are not supported" } });
    return;
  }
  const body = request.body;
  if (hasAcceptedMcpHeaders(request) && isRecord(body) && body.jsonrpc === "2.0" && isValidJsonRpcId(body.id)) {
    const params = isRecord(body.params) ? body.params : undefined;
    if (body.method === "tools/call" && typeof params?.name === "string") {
      const requiredScope = findToolRequiredScope(params.name);
      if (requiredScope !== undefined && !hasScope(principal.scopes, requiredScope)) {
        logMcpAudit({
          event: "tool_call",
          outcome: "denied",
          tokenId: principal.tokenId,
          tokenName: principal.tokenName,
          operation: params.name,
          errorCode: "missing_scope",
        });
        response.status(200).json({
          jsonrpc: "2.0",
          id: body.id,
          result: {
            isError: true,
            content: [{ type: "text", text: `Access denied: token lacks required scope '${requiredScope}'.` }],
          },
        });
        return;
      }
    }
    if (body.method === "resources/read" && typeof params?.uri === "string") {
      const requiredScope = findResourceRequiredScope(params.uri);
      if (requiredScope !== undefined && !hasScope(principal.scopes, requiredScope)) {
        logMcpAudit({
          event: "resource_read",
          outcome: "denied",
          tokenId: principal.tokenId,
          tokenName: principal.tokenName,
          operation: params.uri,
          errorCode: "missing_scope",
        });
        response.status(200).json({
          jsonrpc: "2.0",
          id: body.id,
          error: { code: -32003, message: `Forbidden: token lacks required scope '${requiredScope}'.` },
        });
        return;
      }
    }
  }
  const server = createMcpServer(principal);
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
  response.on("close", () => {
    void server.close().catch(() => undefined);
  });
  await server.connect(transport);
  await transport.handleRequest(request, response, request.body);
});

mcpRoutes.use((_request: Request, response: Response) => {
  response.status(404).json({ message: "Not found" });
});

type ErrorWithStatus = { status?: unknown; type?: unknown };

function errorStatus(error: unknown): ErrorWithStatus | undefined {
  if (typeof error === "object" && error !== null) return error as ErrorWithStatus;
  return undefined;
}

const mcpErrorHandler: ErrorRequestHandler = (error: unknown, _request, response, _next) => {
  if (response.headersSent) return;
  const statusError = errorStatus(error);
  if (statusError?.status === 413 || statusError?.type === "entity.too.large") {
    response.status(413).json({ jsonrpc: "2.0", id: null, error: { code: -32600, message: "Request body exceeds 1 MB limit" } });
  } else if (statusError?.status === 415 || statusError?.type === "charset.unsupported") {
    response.status(415).json({ jsonrpc: "2.0", id: null, error: { code: -32600, message: "Unsupported content type" } });
  } else if (error instanceof SyntaxError || statusError?.status === 400 || statusError?.type === "entity.parse.failed") {
    response.status(400).json({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Request body is not valid JSON" } });
  } else {
    response.status(500).json({ jsonrpc: "2.0", id: null, error: { code: -32603, message: "Internal server error" } });
  }
};

mcpRoutes.use(mcpErrorHandler);
