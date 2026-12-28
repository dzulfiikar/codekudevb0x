import { post, request } from "../../shared/api-client";
import type { CreatedMcpToken, CreateMcpTokenInput, McpToken } from "../../shared/api-types";

export const mcpTokensApi = {
  list: () => request<McpToken[]>("/mcp-tokens"),
  create: (input: CreateMcpTokenInput) => post<CreatedMcpToken>("/mcp-tokens", input),
  delete: (tokenId: string) => request<void>(`/mcp-tokens/${encodeURIComponent(tokenId)}`, { method: "DELETE" }),
};
