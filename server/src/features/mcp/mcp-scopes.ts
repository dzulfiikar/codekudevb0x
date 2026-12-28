import { z } from "zod";
import type { McpScope } from "../../shared/api-types.js";

const allMcpScopeValues = [
  "hosts:read",
  "hosts:write",
  "workspaces:read",
  "workspaces:write",
  "workspaces:exec",
  "projects:write",
  "settings:read",
  "settings:write",
] as const;

export const allMcpScopes: readonly McpScope[] = allMcpScopeValues;

export const mcpScopeSchema = z.enum(allMcpScopeValues);

export function isValidMcpScope(value: unknown): value is McpScope {
  return typeof value === "string" && (allMcpScopes as readonly string[]).includes(value);
}

export function hasScope(grantedScopes: readonly McpScope[], requiredScope: McpScope): boolean {
  return grantedScopes.includes(requiredScope);
}

export const toolRequiredScopes = {
  list_hosts: "hosts:read",
  get_host: "hosts:read",
  check_unsaved_host: "hosts:write",
  check_host: "hosts:write",
  test_host_connection: "hosts:write",
  create_host: "hosts:write",
  prepare_host: "hosts:write",
  delete_host: "hosts:write",
  list_workspaces: "workspaces:read",
  get_workspace: "workspaces:read",
  list_workspace_events: "workspaces:read",
  create_workspace: "workspaces:write",
  delete_workspace: "workspaces:write",
  run_workspace_command: "workspaces:exec",
  create_project: "projects:write",
  get_settings: "settings:read",
  update_settings: "settings:write",
  test_gemini_api_key: "settings:write",
  test_claude_credential: "settings:write",
} as const satisfies Record<string, McpScope>;

export type McpToolName = keyof typeof toolRequiredScopes;

export function findToolRequiredScope(toolName: string): McpScope | undefined {
  return (toolRequiredScopes as Record<string, McpScope | undefined>)[toolName];
}

export function findResourceRequiredScope(uri: string): McpScope | undefined {
  if (uri === "codeku://hosts") return "hosts:read";
  if (uri === "codeku://workspaces") return "workspaces:read";
  if (/^codeku:\/\/workspaces\/[^/]+$/.test(uri)) return "workspaces:read";
  if (uri === "codeku://settings") return "settings:read";
  return undefined;
}
