import { createHash, randomBytes } from "node:crypto";
import { writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { Pool } from "pg";
import type { CreatedMcpToken, EventPage, McpScope, McpToken, Workspace, WorkspaceCommandResult } from "../src/shared/api-types.js";

const baseUrl = process.env.E2E_BASE_URL ?? "http://localhost:8787";
const reportPath = resolve(process.cwd(), "../mcp-e2e-report.json");
const steps: { name: string; status: "ok" | "skipped" | "fail"; ok: boolean; seconds: number; detail?: string }[] = [];
const report = { startedAt: new Date().toISOString(), baseUrl, steps };
const createdTokenIds: string[] = [];
const allPlainTokens: string[] = [];
let expiredTokenId: string | undefined;
let dbPool: Pool | undefined;

function assert(condition: boolean, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

async function step<Result>(name: string, action: () => Promise<Result>): Promise<Result | undefined> {
  const started = Date.now();
  try {
    const result = await action();
    steps.push({ name, status: "ok", ok: true, seconds: Math.round((Date.now() - started) / 1000) });
    console.log(`ok   ${name}`);
    return result;
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    steps.push({ name, status: "fail", ok: false, seconds: Math.round((Date.now() - started) / 1000), detail });
    console.log(`FAIL ${name}: ${detail}`);
    process.exitCode = 1;
    return undefined;
  }
}

function skipStep(name: string, detail: string) {
  steps.push({ name, status: "skipped", ok: true, seconds: 0, detail });
  console.log(`skip ${name} (${detail})`);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function jsonRpcErrorCode(body: unknown): number | undefined {
  if (isRecord(body) && isRecord(body.error) && typeof body.error.code === "number") return body.error.code;
  return undefined;
}

function textOf(result: unknown): string {
  if (!isRecord(result) || !Array.isArray(result.content)) return "";
  const first: unknown = result.content[0];
  if (isRecord(first) && typeof first.text === "string") return first.text;
  return "";
}

function isToolError(result: unknown): boolean {
  return isRecord(result) && result.isError === true;
}

function parsedToolResult(result: unknown): Record<string, unknown> {
  const parsed: unknown = JSON.parse(textOf(result));
  assert(isRecord(parsed), "Tool result text was not a JSON object");
  return parsed;
}

async function postJsonRpc(plainToken: string, payload: unknown, headers: Record<string, string> = {}): Promise<{ status: number; headers: Headers; body: unknown }> {
  const response = await fetch(`${baseUrl}/mcp`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", Authorization: `Bearer ${plainToken}`, ...headers },
    body: typeof payload === "string" ? payload : JSON.stringify(payload),
  });
  const text = await response.text();
  let body: unknown = text;
  try {
    body = JSON.parse(text);
  } catch {
    // Leave non-JSON bodies as text for assertions.
  }
  return { status: response.status, headers: response.headers, body };
}

async function createToken(name: string, scopes: McpScope[]): Promise<CreatedMcpToken> {
  const response = await fetch(`${baseUrl}/api/mcp-tokens`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name, scopes }),
  });
  const text = await response.text();
  assert(response.status === 201, `Create token ${name} -> ${response.status} ${text}`);
  const created = JSON.parse(text) as CreatedMcpToken;
  assert(typeof created.plainToken === "string" && created.plainToken.startsWith("ckdb_mcp_"), "plainToken missing or malformed");
  assert(typeof created.token.id === "string" && created.token.id.length > 0, "token id missing");
  createdTokenIds.push(created.token.id);
  allPlainTokens.push(created.plainToken);
  return created;
}

async function connectMcpClient(plainToken: string): Promise<Client> {
  const client = new Client({ name: "e2e-mcp", version: "1.0.0" });
  const transport = new StreamableHTTPClientTransport(new URL(`${baseUrl}/mcp`), {
    requestInit: { headers: { Authorization: `Bearer ${plainToken}` } },
  });
  await client.connect(transport);
  return client;
}

function getDbPool(): Pool {
  const databaseUrl = process.env.DATABASE_URL;
  assert(databaseUrl !== undefined && databaseUrl.length > 0, "DATABASE_URL is required for the expired-token fixture");
  if (!dbPool) dbPool = new Pool({ connectionString: databaseUrl });
  return dbPool;
}

async function insertExpiredToken(): Promise<string> {
  const plainToken = `ckdb_mcp_${randomBytes(32).toString("base64url")}`;
  const tokenHash = createHash("sha256").update(plainToken).digest("hex");
  const id = crypto.randomUUID();
  await getDbPool().query(
    "INSERT INTO mcp_tokens (id, name, token_hint, token_hash, scopes, expires_at, last_used_at, created_at) VALUES ($1, $2, $3, $4, $5::jsonb, $6, $7, $8)",
    [id, "e2e-expired", `ckdb_mcp_…${plainToken.slice(-4)}`, tokenHash, JSON.stringify(["hosts:read"]), new Date(Date.now() - 3600_000).toISOString(), null, new Date().toISOString()],
  );
  return plainToken;
}

let readOnlyToken: CreatedMcpToken | undefined;

await step("reject untrusted hosts/origins and accept container/LAN hosts", async () => {
  const mcpResponse = await fetch(`${baseUrl}/mcp`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: "https://evil.example" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
  });
  assert(mcpResponse.status === 403, `POST /mcp evil origin -> ${mcpResponse.status}`);
  const tokenResponse = await fetch(`${baseUrl}/api/mcp-tokens`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: "https://evil.example" },
    body: JSON.stringify({ name: "evil", scopes: ["hosts:read"] }),
  });
  assert(tokenResponse.status === 403, `POST /api/mcp-tokens evil origin -> ${tokenResponse.status}`);
  const nullOriginResponse = await fetch(`${baseUrl}/api/mcp-tokens`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: "null" },
    body: JSON.stringify({ name: "null-origin", scopes: ["hosts:read"] }),
  });
  assert(nullOriginResponse.status === 403, `POST /api/mcp-tokens Origin null -> ${nullOriginResponse.status}`);
  // Verify container/private-network hosts work with same-origin requests while public DNS-rebinding hosts fail.
  const { request: httpRequest } = await import("node:http");
  const target = new URL(baseUrl);
  const sendWithHost = (hostHeader: string, originHeader?: string) =>
    new Promise<number>((resolveStatus, reject) => {
      const outgoingRequest = httpRequest(
        {
          hostname: target.hostname,
          port: target.port || 80,
          path: "/api/mcp-tokens",
          method: "GET",
          headers: { Host: hostHeader, ...(originHeader ? { Origin: originHeader } : {}) },
        },
        (incomingResponse) => {
          incomingResponse.resume();
          resolveStatus(incomingResponse.statusCode ?? 0);
        },
      );
      outgoingRequest.on("error", reject);
      outgoingRequest.end();
    });
  assert((await sendWithHost("192.168.1.50:8787", "http://192.168.1.50:8787")) === 200, "LAN IP host rejected");
  assert((await sendWithHost("codeku.tailnet.ts.net", "https://codeku.tailnet.ts.net")) === 200, "Tailscale host rejected");
  assert((await sendWithHost("app:8787", "http://app:8787")) === 200, "Container service host rejected");
  assert((await sendWithHost("192.168.1.50:8787", "https://evil.example")) === 403, "Cross-origin on LAN host allowed");
  assert((await sendWithHost("evil.example:8787", "http://evil.example:8787")) === 403, "Public DNS-rebinding host allowed");
});

await step("reject missing, invalid, and expired tokens", async () => {
  const missing = await fetch(`${baseUrl}/mcp`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
  });
  assert(missing.status === 401, `Missing token -> ${missing.status}`);
  assert((missing.headers.get("WWW-Authenticate") ?? "").includes("Bearer"), "Missing WWW-Authenticate Bearer challenge");
  const invalid = await postJsonRpc("ckdb_mcp_invalid_token_value_123456", { jsonrpc: "2.0", id: 1, method: "tools/list" });
  assert(invalid.status === 401, `Invalid token -> ${invalid.status}`);
  const plainToken = await insertExpiredToken();
  allPlainTokens.push(plainToken);
  const tokenHash = createHash("sha256").update(plainToken).digest("hex");
  const lookup = await getDbPool().query<{ id: string }>("SELECT id FROM mcp_tokens WHERE token_hash = $1", [tokenHash]);
  assert(lookup.rows[0]?.id !== undefined, "Expired token row not found");
  expiredTokenId = lookup.rows[0].id;
  const expired = await postJsonRpc(plainToken, { jsonrpc: "2.0", id: 1, method: "tools/list" });
  assert(expired.status === 401, `Expired token -> ${expired.status}`);
});

await step("token lifecycle and validation on /api/mcp-tokens", async () => {
  const emptyScopes = await fetch(`${baseUrl}/api/mcp-tokens`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name: "empty-scopes", scopes: [] }),
  });
  assert(emptyScopes.status === 400, `Empty scopes -> ${emptyScopes.status}`);
  for (const expiresInDays of [0, 999]) {
    const response = await fetch(`${baseUrl}/api/mcp-tokens`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: `bad-expiry-${expiresInDays}`, scopes: ["hosts:read"], expiresInDays }),
    });
    assert(response.status === 400, `expiresInDays ${expiresInDays} -> ${response.status}`);
  }
  const created = await createToken("e2e-lifecycle", ["hosts:read"]);
  const listResponse = await fetch(`${baseUrl}/api/mcp-tokens`);
  assert(listResponse.status === 200, `List tokens -> ${listResponse.status}`);
  const listed = (await listResponse.json()) as McpToken[];
  assert(listed.some((entry) => entry.id === created.token.id && entry.tokenHint === created.token.tokenHint), "Created token not listed with tokenHint");
  assert(!JSON.stringify(listed).includes(created.plainToken), "Listed tokens leak plainToken");
  assert(!JSON.stringify(listed).includes("tokenHash"), "Listed tokens leak tokenHash");
  const deleteResponse = await fetch(`${baseUrl}/api/mcp-tokens/${created.token.id}`, { method: "DELETE" });
  assert(deleteResponse.status === 204, `Revoke -> ${deleteResponse.status}`);
  const revoked = await postJsonRpc(created.plainToken, { jsonrpc: "2.0", id: 1, method: "tools/list" });
  assert(revoked.status === 401, `Revoked token -> ${revoked.status}`);
  // Cache-Control is checked on a fresh creation whose token is cleaned up in finally.
  const cacheTokenResponse = await fetch(`${baseUrl}/api/mcp-tokens`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name: "e2e-cache-control", scopes: ["hosts:read"] }),
  });
  assert(cacheTokenResponse.status === 201, `Create cache-check token -> ${cacheTokenResponse.status}`);
  assert((cacheTokenResponse.headers.get("Cache-Control") ?? "").includes("no-store"), "Cache-Control missing no-store");
  const cacheCreated = (await cacheTokenResponse.json()) as CreatedMcpToken;
  createdTokenIds.push(cacheCreated.token.id);
  allPlainTokens.push(cacheCreated.plainToken);
});

await step("HTTP protocol and parser edge cases on /mcp", async () => {
  readOnlyToken = await createToken("e2e-read-only", ["hosts:read", "workspaces:read", "settings:read"]);
  const plainToken = readOnlyToken.plainToken;
  const getResponse = await fetch(`${baseUrl}/mcp`, { method: "GET", headers: { Authorization: `Bearer ${plainToken}` } });
  assert(getResponse.status === 405, `GET /mcp -> ${getResponse.status}`);
  assert((getResponse.headers.get("Allow") ?? "").includes("POST"), "Allow header missing POST");
  const deleteResponse = await fetch(`${baseUrl}/mcp`, { method: "DELETE", headers: { Authorization: `Bearer ${plainToken}` } });
  assert(deleteResponse.status === 405, `DELETE /mcp -> ${deleteResponse.status}`);
  const unknownResponse = await fetch(`${baseUrl}/mcp/unknown`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${plainToken}` },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
  });
  assert(unknownResponse.status === 404, `POST /mcp/unknown -> ${unknownResponse.status}`);
  const batch = await postJsonRpc(plainToken, [{ jsonrpc: "2.0", id: 1, method: "tools/list" }]);
  assert(batch.status === 400, `Batch -> ${batch.status}`);
  assert(jsonRpcErrorCode(batch.body) === -32600, `Batch error code ${jsonRpcErrorCode(batch.body)}`);
  const malformed = await postJsonRpc(plainToken, "{bad json");
  assert(malformed.status === 400, `Malformed JSON -> ${malformed.status}`);
  assert(jsonRpcErrorCode(malformed.body) === -32700, `Malformed error code ${jsonRpcErrorCode(malformed.body)}`);
  const oversized = await postJsonRpc(plainToken, { jsonrpc: "2.0", id: 1, method: "tools/list", params: { pad: "x".repeat(1_100_000) } });
  assert(oversized.status === 413, `Oversized -> ${oversized.status}`);
  const unsupported = await fetch(`${baseUrl}/mcp`, {
    method: "POST",
    headers: { "Content-Type": "text/plain", Accept: "application/json, text/event-stream", Authorization: `Bearer ${plainToken}` },
    body: "hello",
  });
  assert(unsupported.status === 415, `text/plain -> ${unsupported.status}`);
  const unacceptable = await postJsonRpc(
    plainToken,
    { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "e2e-mcp", version: "1.0.0" } } },
    { Accept: "text/plain" },
  );
  assert(unacceptable.status === 406, `Accept text/plain -> ${unacceptable.status}`);
});

await step("read-only token discovery, reads, and write denials", async () => {
  const discoveryToken = await createToken("e2e-read-only-discovery", ["hosts:read", "workspaces:read", "settings:read"]);
  const client = await connectMcpClient(discoveryToken.plainToken);
  try {
    const tools = await client.listTools();
    const toolNames = tools.tools.map((tool) => tool.name).toSorted();
    assert(
      JSON.stringify(toolNames) === JSON.stringify(["get_host", "get_settings", "get_workspace", "list_hosts", "list_workspace_events", "list_workspaces"]),
      `Tool names ${JSON.stringify(toolNames)}`,
    );
    const resources = await client.listResources();
    const resourceUris = resources.resources.map((resource) => resource.uri);
    for (const uri of ["codeku://hosts", "codeku://workspaces", "codeku://settings"]) {
      assert(resourceUris.includes(uri), `Missing resource ${uri}`);
    }
    const templates = await client.listResourceTemplates();
    assert(templates.resourceTemplates.some((template) => template.uriTemplate === "codeku://workspaces/{workspaceId}"), "Missing workspace resource template");
    await client.callTool({ name: "list_hosts", arguments: {} });
    const workspacesResult = await client.callTool({ name: "list_workspaces", arguments: {} });
    await client.callTool({ name: "get_settings", arguments: {} });
    await client.readResource({ uri: "codeku://hosts" });
    await client.readResource({ uri: "codeku://workspaces" });
    await client.readResource({ uri: "codeku://settings" });
    const workspacesParsed: unknown = JSON.parse(textOf(workspacesResult));
    assert(Array.isArray(workspacesParsed), "list_workspaces did not return an array");
    const workspaces = workspacesParsed as Workspace[];
    const firstWorkspace = workspaces[0];
    if (firstWorkspace) {
      await client.callTool({ name: "get_workspace", arguments: { workspaceId: firstWorkspace.id } });
      await client.readResource({ uri: `codeku://workspaces/${firstWorkspace.id}` });
      const eventsResult = await client.callTool({ name: "list_workspace_events", arguments: { workspaceId: firstWorkspace.id } });
      const eventsPage = parsedToolResult(eventsResult) as unknown as EventPage;
      assert(Array.isArray(eventsPage.events), "events missing");
      assert(typeof eventsPage.hasMore === "boolean", "hasMore missing");
      assert(eventsPage.nextAfterId === null || typeof eventsPage.nextAfterId === "number", "nextAfterId missing");
    }
  } finally {
    await client.close().catch(() => undefined);
  }
  for (const toolName of ["delete_workspace", "update_settings", "run_workspace_command", "create_project"]) {
    const response = await postJsonRpc(discoveryToken.plainToken, {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: toolName, arguments: {} },
    });
    assert(response.status === 200, `${toolName} -> ${response.status}`);
    assert(isRecord(response.body) && isRecord(response.body.result), `${toolName} missing result`);
    assert(response.body.result.isError === true, `${toolName} not isError`);
    const content = response.body.result.content;
    assert(Array.isArray(content) && isRecord(content[0]) && typeof content[0].text === "string" && /scope/i.test(content[0].text), `${toolName} error text missing scope`);
  }
});

await step("write-only token empty capabilities, resource -32003 denial, and non-disclosure", async () => {
  const writeToken = await createToken("e2e-settings-write", ["settings:write"]);
  const client = await connectMcpClient(writeToken.plainToken);
  try {
    const tools = await client.listTools();
    assert(
      JSON.stringify(tools.tools.map((tool) => tool.name).toSorted()) === JSON.stringify(["test_claude_credential", "test_gemini_api_key", "update_settings"]),
      `Write-only tools ${JSON.stringify(tools.tools.map((tool) => tool.name))}`,
    );
    const resources = await client.listResources();
    assert(resources.resources.length === 0, `Write-only resources ${resources.resources.length}`);
    const templates = await client.listResourceTemplates();
    assert(templates.resourceTemplates.length === 0, `Write-only templates ${templates.resourceTemplates.length}`);
    const settingsResponse = await fetch(`${baseUrl}/api/settings`);
    assert(settingsResponse.status === 200, `GET /api/settings -> ${settingsResponse.status}`);
    const current = (await settingsResponse.json()) as { agentProvider: string };
    assert(current.agentProvider === "gemini" || current.agentProvider === "claude", `agentProvider ${current.agentProvider}`);
    const updated = await client.callTool({ name: "update_settings", arguments: { agentProvider: current.agentProvider } });
    const parsed = parsedToolResult(updated);
    assert(parsed.updated === true, "update_settings updated !== true");
    assert(JSON.stringify(parsed.updatedFields) === JSON.stringify(["agentProvider"]), `updatedFields ${JSON.stringify(parsed.updatedFields)}`);
    const serialized = JSON.stringify(parsed);
    for (const forbidden of ["geminiApiKeyHint", "claudeCredentialHint", "agentPrompt"]) {
      assert(!serialized.includes(forbidden), `update_settings leaked ${forbidden}`);
    }
    const invalidTest = await client.callTool({ name: "test_gemini_api_key", arguments: { geminiApiKey: "invalid-e2e-canary-key" } });
    const testParsed = parsedToolResult(invalidTest);
    assert(testParsed.ok === false, "test_gemini_api_key with invalid key returned ok");
    assert(testParsed.message === "Gemini API key test failed", `Unexpected unsanitized message: ${String(testParsed.message)}`);
  } finally {
    await client.close().catch(() => undefined);
  }
  const denied = await postJsonRpc(writeToken.plainToken, {
    jsonrpc: "2.0",
    id: 1,
    method: "resources/read",
    params: { uri: "codeku://settings" },
  });
  assert(denied.status === 200, `resources/read -> ${denied.status}`);
  assert(jsonRpcErrorCode(denied.body) === -32003, `resources/read error code ${jsonRpcErrorCode(denied.body)}`);
});

await step("workspaces:write without projects:write rejects firstProjectRepoUrl", async () => {
  const token = await createToken("e2e-workspaces-write", ["workspaces:write"]);
  const client = await connectMcpClient(token.plainToken);
  try {
    const result = await client.callTool({
      name: "create_workspace",
      arguments: {
        hostId: "nonexistent",
        name: "demo-test",
        sshPublicKey: "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6ZAGSP3Y7Xw4F3JdA1nWwZg2q2w",
        firstProjectRepoUrl: "https://github.com/example/demo",
      },
    });
    assert(isToolError(result), "create_workspace with firstProjectRepoUrl not isError");
    assert(textOf(result).includes("projects:write"), "create_workspace error missing projects:write");
  } finally {
    await client.close().catch(() => undefined);
  }
});

await step("hosts:write SSRF URL guard", async () => {
  const token = await createToken("e2e-hosts-write", ["hosts:write"]);
  const client = await connectMcpClient(token.plainToken);
  try {
    for (const baseUrlCandidate of ["http://127.0.0.1:8787", "https://169.254.169.254"]) {
      const result = await client.callTool({
        name: "check_unsaved_host",
        arguments: { baseUrl: baseUrlCandidate, tokenId: "root@pam!test", tokenSecret: "secret" },
      });
      assert(isToolError(result), `check_unsaved_host ${baseUrlCandidate} not rejected`);
    }
  } finally {
    await client.close().catch(() => undefined);
  }
});

await step("per-token rate limiting returns 429 with Retry-After", async () => {
  const token = await createToken("e2e-rate-limit", ["hosts:read"]);
  let sawRateLimit = false;
  for (let attempt = 0; attempt < 35 && !sawRateLimit; attempt += 1) {
    const response = await postJsonRpc(token.plainToken, { jsonrpc: "2.0", id: 1, method: "tools/list" });
    if (response.status === 429) {
      sawRateLimit = true;
      const retryAfter = Number(response.headers.get("Retry-After"));
      assert(Number.isFinite(retryAfter) && retryAfter >= 1, `Retry-After ${response.headers.get("Retry-After")}`);
    }
  }
  assert(sawRateLimit, "No 429 within 35 requests");
});

const liveWorkspaceId = process.env.E2E_WORKSPACE_ID;
if (!liveWorkspaceId) {
  skipStep("optional live run_workspace_command", "set E2E_WORKSPACE_ID to enable");
} else {
await step("optional live run_workspace_command", async () => {
  const workspaceId = liveWorkspaceId;
  const token = await createToken("e2e-workspaces-exec", ["workspaces:exec"]);
  const client = await connectMcpClient(token.plainToken);
  try {
    const echoResult = await client.callTool(
      { name: "run_workspace_command", arguments: { workspaceId, command: "echo mcp-ok" } },
      undefined,
      { timeout: 60_000 },
    );
    const echoParsed = parsedToolResult(echoResult) as unknown as WorkspaceCommandResult;
    assert(echoParsed.exitCode === 0, `echo exitCode ${echoParsed.exitCode}`);
    assert(echoParsed.stdout.includes("mcp-ok"), `echo stdout ${echoParsed.stdout}`);
    const missingDir = await client.callTool(
      { name: "run_workspace_command", arguments: { workspaceId, command: "echo should-not-run", workingDirectory: "/nonexistent-mcp-dir" } },
      undefined,
      { timeout: 60_000 },
    );
    const missingParsed = parsedToolResult(missingDir) as unknown as WorkspaceCommandResult;
    assert(missingParsed.exitCode !== 0, "Nonexistent workingDirectory returned exitCode 0");
    assert(!missingParsed.stdout.includes("should-not-run"), "Command ran in nonexistent workingDirectory");
    const timedOut = await client.callTool(
      { name: "run_workspace_command", arguments: { workspaceId, command: "sleep 5", timeoutSeconds: 1 } },
      undefined,
      { timeout: 60_000 },
    );
    const timedParsed = parsedToolResult(timedOut) as unknown as WorkspaceCommandResult;
    assert(timedParsed.timedOut === true, "sleep 5 with timeoutSeconds 1 not timedOut");
  } finally {
    await client.close().catch(() => undefined);
  }
});
}

await step("secret canary check", async () => {
  const serialized = JSON.stringify(report);
  for (const plainToken of allPlainTokens) {
    assert(!serialized.includes(plainToken), "Report contains a plaintext MCP token");
  }
});

try {
  // Intentionally empty: cleanup runs in finally.
} finally {
  for (const tokenId of createdTokenIds) {
    await fetch(`${baseUrl}/api/mcp-tokens/${tokenId}`, { method: "DELETE" }).catch(() => undefined);
  }
  if (dbPool) {
    if (expiredTokenId) await dbPool.query("DELETE FROM mcp_tokens WHERE id = $1", [expiredTokenId]).catch(() => undefined);
    await dbPool.end().catch(() => undefined);
  }
  writeFileSync(reportPath, `${JSON.stringify({ ...report, finishedAt: new Date().toISOString() }, null, 2)}\n`);
  console.log(`Report written to ${reportPath}`);
}
