export type McpAuditEvent = "auth_failed" | "origin_rejected" | "rate_limited" | "batch_rejected" | "tool_call" | "resource_read";

export type McpAuditOutcome = "success" | "denied" | "error";

export type McpAuditInput = {
  event: McpAuditEvent;
  outcome: McpAuditOutcome;
  tokenId?: string;
  tokenName?: string;
  operation?: string;
  resourceId?: string;
  durationMs?: number;
  errorCode?: string;
};

export function logMcpAudit(input: McpAuditInput): void {
  const entry = {
    id: crypto.randomUUID(),
    timestamp: new Date().toISOString(),
    event: input.event,
    outcome: input.outcome,
    ...(input.tokenId && { tokenId: input.tokenId }),
    ...(input.tokenName && { tokenName: input.tokenName }),
    ...(input.operation && { operation: input.operation }),
    ...(input.resourceId && { resourceId: input.resourceId }),
    ...(input.durationMs !== undefined && { durationMs: input.durationMs }),
    ...(input.errorCode && { errorCode: input.errorCode }),
  };
  process.stdout.write(`${JSON.stringify(entry)}\n`);
}
