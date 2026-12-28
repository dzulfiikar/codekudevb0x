import { McpServer, ResourceTemplate } from "@modelcontextprotocol/sdk/server/mcp.js";
import {
  ListResourcesRequestSchema,
  ListResourceTemplatesRequestSchema,
  ListToolsRequestSchema,
  McpError,
  ReadResourceRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { eventService } from "../events/event-service.js";
import { checkHostBody, createHostBody } from "../hosts/host-schemas.js";
import { hostService } from "../hosts/host-service.js";
import { createProjectBody } from "../projects/project-schemas.js";
import { projectService } from "../projects/project-service.js";
import { saveSettingsBody, testClaudeCredentialBody, testGeminiApiKeyBody } from "../settings/settings-schemas.js";
import { settingsService } from "../settings/settings-service.js";
import { createWorkspaceBody, runWorkspaceCommandBody } from "../workspaces/workspace-schemas.js";
import { workspaceService } from "../workspaces/workspace-service.js";
import { ConflictError, HostNotReadyError, InvalidInputError, NotFoundError } from "../../shared/errors.js";
import { logMcpAudit } from "./mcp-audit.js";
import { findResourceRequiredScope, findToolRequiredScope, hasScope } from "./mcp-scopes.js";
import { mcpTokenService, type McpPrincipal } from "./mcp-token-service.js";

type CallToolResult = {
  content: { type: "text"; text: string }[];
  isError?: boolean;
};

type SafeError = { code: string; message: string };

function toSafeError(error: unknown, includeHostCheckDetails: boolean): SafeError {
  if (error instanceof HostNotReadyError) {
    return {
      code: "host_not_ready",
      message: includeHostCheckDetails ? JSON.stringify({ message: error.message, check: error.check }) : error.message,
    };
  }
  if (error instanceof InvalidInputError) return { code: "invalid_input", message: error.message };
  if (error instanceof z.ZodError) return { code: "invalid_input", message: z.prettifyError(error) };
  if (error instanceof NotFoundError) return { code: "not_found", message: error.message };
  if (error instanceof ConflictError) return { code: "conflict", message: error.message };
  return { code: "internal_error", message: `Internal server error (ref ${crypto.randomUUID().slice(0, 8)})` };
}

class ToolTextError extends Error {
  constructor(
    readonly text: string,
    readonly outcome: "denied" | "error",
    readonly errorCode: string,
    readonly event: "tool_call" | "rate_limited" = "tool_call",
  ) {
    super(text);
  }
}

function textResult(data: unknown): CallToolResult {
  return { content: [{ type: "text", text: JSON.stringify(data) }] };
}

function errorResult(text: string): CallToolResult {
  return { isError: true, content: [{ type: "text", text }] };
}

function resourceIdFromArgs(args: Record<string, unknown>): string | undefined {
  if (typeof args.hostId === "string") return args.hostId;
  if (typeof args.workspaceId === "string") return args.workspaceId;
  return undefined;
}

async function executeTool(
  principal: McpPrincipal,
  toolName: string,
  args: Record<string, unknown>,
  run: () => Promise<unknown>,
): Promise<CallToolResult> {
  const startedAt = Date.now();
  const resourceId = resourceIdFromArgs(args);
  const auditBase = {
    tokenId: principal.tokenId,
    tokenName: principal.tokenName,
    operation: toolName,
    ...(resourceId !== undefined && { resourceId }),
  };
  try {
    const requiredScope = findToolRequiredScope(toolName);
    if (requiredScope !== undefined && !hasScope(principal.scopes, requiredScope)) {
      logMcpAudit({ event: "tool_call", outcome: "denied", ...auditBase, durationMs: Date.now() - startedAt, errorCode: "missing_scope" });
      return errorResult(`Access denied: token lacks required scope '${requiredScope}'.`);
    }
    const data = await run();
    logMcpAudit({ event: "tool_call", outcome: "success", ...auditBase, durationMs: Date.now() - startedAt });
    return textResult(data);
  } catch (error) {
    if (error instanceof ToolTextError) {
      logMcpAudit({ event: error.event, outcome: error.outcome, ...auditBase, durationMs: Date.now() - startedAt, errorCode: error.errorCode });
      return errorResult(error.text);
    }
    const safe = toSafeError(error, hasScope(principal.scopes, "hosts:read"));
    logMcpAudit({ event: "tool_call", outcome: "error", ...auditBase, durationMs: Date.now() - startedAt, errorCode: safe.code });
    return errorResult(safe.message);
  }
}

async function readResource(
  principal: McpPrincipal,
  operation: string,
  resourceId: string,
  load: () => Promise<unknown>,
): Promise<{ contents: { uri: string; mimeType: string; text: string }[] }> {
  const startedAt = Date.now();
  try {
    const data = await load();
    logMcpAudit({
      event: "resource_read",
      outcome: "success",
      tokenId: principal.tokenId,
      tokenName: principal.tokenName,
      operation,
      resourceId,
      durationMs: Date.now() - startedAt,
    });
    return { contents: [{ uri: operation, mimeType: "application/json", text: JSON.stringify(data) }] };
  } catch (error) {
    const safe = toSafeError(error, false);
    logMcpAudit({
      event: "resource_read",
      outcome: "error",
      tokenId: principal.tokenId,
      tokenName: principal.tokenName,
      operation,
      resourceId,
      durationMs: Date.now() - startedAt,
      errorCode: safe.code,
    });
    if (error instanceof NotFoundError) throw new McpError(-32002, safe.message);
    throw new McpError(-32603, safe.message);
  }
}

const hostIdSchema = z.object({ hostId: z.string().min(1) });
const workspaceIdSchema = z.object({ workspaceId: z.string().min(1) });

export function createMcpServer(principal: McpPrincipal): McpServer {
  const server = new McpServer(
    { name: "codekudevb0x", version: "1.0.0" },
    { capabilities: { tools: {}, resources: {} }, maxToolInputElements: 200 },
  );

  let registeredToolCount = 0;
  let registeredResourceCount = 0;

  if (hasScope(principal.scopes, "hosts:read")) {
    registeredToolCount += 1;
    server.registerTool(
      "list_hosts",
      { description: "List all configured Proxmox hosts and their readiness status.", annotations: { readOnlyHint: true } },
      async () => executeTool(principal, "list_hosts", {}, async () => hostService.list()),
    );
  }
  if (hasScope(principal.scopes, "hosts:read")) {
    registeredToolCount += 1;
    server.registerTool(
      "get_host",
      { description: "Get a single Proxmox host by ID.", inputSchema: hostIdSchema, annotations: { readOnlyHint: true } },
      async (args) => executeTool(principal, "get_host", args, async () => hostService.get(args.hostId)),
    );
  }
  if (hasScope(principal.scopes, "hosts:write")) {
    registeredToolCount += 1;
    server.registerTool(
      "check_unsaved_host",
      { description: "Run Proxmox readiness checks on unsaved host connection parameters.", inputSchema: checkHostBody, annotations: { readOnlyHint: true } },
      async (args) => executeTool(principal, "check_unsaved_host", args, async () => hostService.checkUnsavedHost(args)),
    );
  }
  if (hasScope(principal.scopes, "hosts:write")) {
    registeredToolCount += 1;
    server.registerTool(
      "check_host",
      { description: "Re-run readiness checks on a saved Proxmox host.", inputSchema: hostIdSchema, annotations: { idempotentHint: true } },
      async (args) =>
        executeTool(principal, "check_host", args, async () => {
          const check = await hostService.checkSavedHost(args.hostId);
          if (!hasScope(principal.scopes, "hosts:read")) {
            return { hostId: args.hostId, ready: check.ready, checkedAt: check.checkedAt };
          }
          return check;
        }),
    );
  }
  if (hasScope(principal.scopes, "hosts:write")) {
    registeredToolCount += 1;
    server.registerTool(
      "test_host_connection",
      { description: "Test API connectivity to a saved Proxmox host and return its version.", inputSchema: hostIdSchema, annotations: { idempotentHint: true } },
      async (args) =>
        executeTool(principal, "test_host_connection", args, async () => {
          const result = await hostService.testConnection(args.hostId);
          if (!hasScope(principal.scopes, "hosts:read")) {
            return { hostId: args.hostId, ok: result.ok };
          }
          return result.ok ? result : { ok: false, message: "Connection test failed" };
        }),
    );
  }
  if (hasScope(principal.scopes, "hosts:write")) {
    registeredToolCount += 1;
    server.registerTool(
      "create_host",
      { description: "Validate readiness and save a new Proxmox host.", inputSchema: createHostBody },
      async (args) =>
        executeTool(principal, "create_host", args, async () => {
          const host = await hostService.create(args);
          if (!hasScope(principal.scopes, "hosts:read")) {
            return { id: host.id, name: host.name, templateStatus: host.templateStatus };
          }
          return host;
        }),
    );
  }
  if (hasScope(principal.scopes, "hosts:write")) {
    registeredToolCount += 1;
    server.registerTool(
      "prepare_host",
      { description: "Start asynchronous Ubuntu 24.04 cloud-init VM template preparation on a host.", inputSchema: hostIdSchema },
      async (args) =>
        executeTool(principal, "prepare_host", args, async () => {
          await hostService.startTemplatePreparation(args.hostId);
          return { started: true, hostId: args.hostId };
        }),
    );
  }
  if (hasScope(principal.scopes, "hosts:write")) {
    registeredToolCount += 1;
    server.registerTool(
      "delete_host",
      { description: "Delete a Proxmox host that has no remaining workspaces.", inputSchema: hostIdSchema, annotations: { destructiveHint: true } },
      async (args) =>
        executeTool(principal, "delete_host", args, async () => {
          await hostService.delete(args.hostId);
          return { deleted: true, hostId: args.hostId };
        }),
    );
  }
  if (hasScope(principal.scopes, "workspaces:read")) {
    registeredToolCount += 1;
    server.registerTool(
      "list_workspaces",
      { description: "List all workspaces and their projects.", annotations: { readOnlyHint: true } },
      async () => executeTool(principal, "list_workspaces", {}, async () => workspaceService.list()),
    );
  }
  if (hasScope(principal.scopes, "workspaces:read")) {
    registeredToolCount += 1;
    server.registerTool(
      "get_workspace",
      { description: "Get a single workspace and its projects by ID.", inputSchema: workspaceIdSchema, annotations: { readOnlyHint: true } },
      async (args) => executeTool(principal, "get_workspace", args, async () => workspaceService.get(args.workspaceId)),
    );
  }
  if (hasScope(principal.scopes, "workspaces:read")) {
    registeredToolCount += 1;
    server.registerTool(
      "list_workspace_events",
      {
        description: "List paginated workspace or project events in ascending order. Use nextAfterId to poll for newer events.",
        inputSchema: z.object({
          workspaceId: z.string().min(1),
          afterId: z.number().int().min(0).optional(),
          projectId: z.string().min(1).optional(),
          limit: z.number().int().min(1).max(500).optional(),
        }),
        annotations: { readOnlyHint: true },
      },
      async (args) =>
        executeTool(principal, "list_workspace_events", args, async () =>
          eventService.listPage(args.workspaceId, { afterId: args.afterId, projectId: args.projectId, limit: args.limit }),
        ),
    );
  }
  if (hasScope(principal.scopes, "workspaces:write")) {
    registeredToolCount += 1;
    server.registerTool(
      "create_workspace",
      {
        description: "Start asynchronous provisioning of a new sandbox VM workspace on a ready host. Passing firstProjectRepoUrl also requires scope 'projects:write'.",
        inputSchema: createWorkspaceBody,
      },
      async (args) =>
        executeTool(principal, "create_workspace", args, async () => {
          if (args.firstProjectRepoUrl && !hasScope(principal.scopes, "projects:write")) {
            throw new ToolTextError(
              "Access denied: creating a workspace with firstProjectRepoUrl also requires scope 'projects:write'.",
              "denied",
              "missing_scope_projects_write",
            );
          }
          const workspace = await workspaceService.create(args);
          if (!hasScope(principal.scopes, "workspaces:read")) {
            return { id: workspace.id, name: workspace.name, status: workspace.status };
          }
          return workspace;
        }),
    );
  }
  if (hasScope(principal.scopes, "workspaces:write")) {
    registeredToolCount += 1;
    server.registerTool(
      "delete_workspace",
      { description: "Stop and purge a workspace VM and delete its records.", inputSchema: workspaceIdSchema, annotations: { destructiveHint: true } },
      async (args) =>
        executeTool(principal, "delete_workspace", args, async () => {
          await workspaceService.delete(args.workspaceId);
          return { deleting: true, workspaceId: args.workspaceId };
        }),
    );
  }
  if (hasScope(principal.scopes, "workspaces:exec")) {
    registeredToolCount += 1;
    server.registerTool(
      "run_workspace_command",
      {
        description: "Execute a shell command inside a running workspace VM via Proxmox guest agent as the workspace user. Avoid passing secrets on the command line.",
        inputSchema: z.object({ workspaceId: z.string().min(1), ...runWorkspaceCommandBody.shape }),
        annotations: { destructiveHint: true, openWorldHint: true },
      },
      async (args) =>
        executeTool(principal, "run_workspace_command", args, async () => {
          const parsed = runWorkspaceCommandBody.parse({
            command: args.command,
            projectName: args.projectName,
            workingDirectory: args.workingDirectory,
            timeoutSeconds: args.timeoutSeconds,
          });
          const limit = mcpTokenService.checkExecRateLimit(principal.tokenId);
          if (!limit.allowed) {
            throw new ToolTextError(
              `Rate limit exceeded for workspace commands. Retry after ${limit.retryAfterSeconds ?? 1}s.`,
              "denied",
              "exec_rate_limit",
              "rate_limited",
            );
          }
          if (!mcpTokenService.tryAcquireExecSlot(principal.tokenId)) {
            throw new ToolTextError("Too many concurrent workspace commands for this token.", "denied", "exec_concurrency_limit");
          }
          try {
            return await workspaceService.runCommand(args.workspaceId, {
              command: parsed.command,
              projectName: parsed.projectName,
              workingDirectory: parsed.workingDirectory,
              timeoutSeconds: parsed.timeoutSeconds,
              actorLabel: `MCP token "${principal.tokenName}"`,
            });
          } finally {
            mcpTokenService.releaseExecSlot(principal.tokenId);
          }
        }),
    );
  }
  if (hasScope(principal.scopes, "projects:write")) {
    registeredToolCount += 1;
    server.registerTool(
      "create_project",
      {
        description: "Queue cloning a GitHub repository into a running workspace and configuring its dev services with the setup agent.",
        inputSchema: z.object({ workspaceId: z.string().min(1), ...createProjectBody.shape }),
      },
      async (args) =>
        executeTool(principal, "create_project", args, async () => {
          const project = await projectService.create(args.workspaceId, createProjectBody.parse(args));
          if (!hasScope(principal.scopes, "workspaces:read")) {
            return { id: project.id, workspaceId: project.workspaceId, name: project.name, status: project.status };
          }
          return project;
        }),
    );
  }
  if (hasScope(principal.scopes, "settings:read")) {
    registeredToolCount += 1;
    server.registerTool(
      "get_settings",
      { description: "Read current setup-agent provider, models, prompt, and masked credential hints (never raw secrets).", annotations: { readOnlyHint: true } },
      async () => executeTool(principal, "get_settings", {}, async () => settingsService.get()),
    );
  }
  if (hasScope(principal.scopes, "settings:write")) {
    registeredToolCount += 1;
    server.registerTool(
      "update_settings",
      {
        description: "Update setup-agent provider, credentials, models, or agent prompt. Omit credential fields to keep stored values; pass an empty string to remove them.",
        inputSchema: saveSettingsBody,
      },
      async (args) =>
        executeTool(principal, "update_settings", args, async () => {
          const updated = await settingsService.save(args);
          if (!hasScope(principal.scopes, "settings:read")) {
            return {
              updated: true,
              updatedFields: Object.entries(args)
                .filter(([, value]) => value !== undefined)
                .map(([key]) => key),
            };
          }
          return updated;
        }),
    );
  }
  if (hasScope(principal.scopes, "settings:write")) {
    registeredToolCount += 1;
    server.registerTool(
      "test_gemini_api_key",
      { description: "Test the provided Gemini API key, or the stored key when omitted.", inputSchema: testGeminiApiKeyBody, annotations: { readOnlyHint: true } },
      async (args) =>
        executeTool(principal, "test_gemini_api_key", args, async () => {
          const result = await settingsService.testGeminiApiKey(args.geminiApiKey);
          if (!result.ok) return { ok: false, message: "Gemini API key test failed" };
          return hasScope(principal.scopes, "settings:read") ? result : { ok: true };
        }),
    );
  }
  if (hasScope(principal.scopes, "settings:write")) {
    registeredToolCount += 1;
    server.registerTool(
      "test_claude_credential",
      { description: "Test the provided Claude credential, or the stored credential when omitted.", inputSchema: testClaudeCredentialBody, annotations: { readOnlyHint: true } },
      async (args) =>
        executeTool(principal, "test_claude_credential", args, async () => {
          const result = await settingsService.testClaudeCredential(args.claudeCredential);
          if (!result.ok) return { ok: false, message: "Claude credential test failed" };
          return hasScope(principal.scopes, "settings:read") ? result : { ok: true };
        }),
    );
  }

  if (hasScope(principal.scopes, "hosts:read")) {
    registeredResourceCount += 1;
    server.registerResource(
      "hosts",
      "codeku://hosts",
      { mimeType: "application/json" },
      async (uri) => readResource(principal, uri.href, uri.href, async () => hostService.list()),
    );
  }
  if (hasScope(principal.scopes, "workspaces:read")) {
    registeredResourceCount += 1;
    server.registerResource(
      "workspaces",
      "codeku://workspaces",
      { mimeType: "application/json" },
      async (uri) => readResource(principal, uri.href, uri.href, async () => workspaceService.list()),
    );
  }
  if (hasScope(principal.scopes, "workspaces:read")) {
    registeredResourceCount += 1;
    server.registerResource(
      "workspace",
      new ResourceTemplate("codeku://workspaces/{workspaceId}", { list: undefined }),
      { mimeType: "application/json" },
      async (uri, variables) => {
        const workspaceId = variables.workspaceId;
        if (typeof workspaceId !== "string" || !workspaceId) throw new McpError(-32002, "Resource not found");
        return readResource(principal, uri.href, workspaceId, async () => workspaceService.get(workspaceId));
      },
    );
  }
  if (hasScope(principal.scopes, "settings:read")) {
    registeredResourceCount += 1;
    server.registerResource(
      "settings",
      "codeku://settings",
      { mimeType: "application/json" },
      async (uri) => readResource(principal, uri.href, uri.href, async () => settingsService.get()),
    );
  }

  if (registeredToolCount === 0) {
    server.server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: [] }));
  }
  if (registeredResourceCount === 0) {
    server.server.setRequestHandler(ListResourcesRequestSchema, async () => ({ resources: [] }));
    server.server.setRequestHandler(ListResourceTemplatesRequestSchema, async () => ({ resourceTemplates: [] }));
    server.server.setRequestHandler(ReadResourceRequestSchema, async (request) => {
      const required = findResourceRequiredScope(request.params.uri);
      if (required) {
        logMcpAudit({
          event: "resource_read",
          outcome: "denied",
          tokenId: principal.tokenId,
          tokenName: principal.tokenName,
          operation: request.params.uri,
          errorCode: "missing_scope",
        });
        throw new McpError(-32003, `Forbidden: token lacks required scope '${required}'.`);
      }
      throw new McpError(-32002, "Resource not found");
    });
  }

  return server;
}
