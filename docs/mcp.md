# CodekuDevB0x MCP Server

CodekuDevB0x exposes a stateless **Model Context Protocol (MCP)** server over **Streamable HTTP** at `POST /mcp` on the existing Express server (port `8787`). External AI agents can manage Proxmox hosts, provision sandbox VMs, deploy projects, inspect workspace events, configure setup-agent settings, and optionally execute commands inside running workspace VMs — all gated by scoped Bearer tokens.

---

## Quick start

1. Open **Settings** (`http://localhost:8787/settings`) and scroll to **MCP access**.
2. Create a token with a label, explicit scopes (or a preset), and optional expiration. Copy the plaintext token (`ckdb_mcp_...`) from the one-time banner.
3. Configure your MCP client with the Streamable HTTP endpoint and `Authorization: Bearer` header:

```json
{
  "mcpServers": {
    "codekudevb0x": {
      "type": "http",
      "url": "http://localhost:8787/mcp",
      "headers": {
        "Authorization": "Bearer <YOUR_MCP_TOKEN>"
      }
    }
  }
}
```

### Verify with `curl`

```sh
curl -sS -X POST http://localhost:8787/mcp \
  -H "Authorization: Bearer <YOUR_MCP_TOKEN>" \
  -H "Content-Type: application/json" \
  -H "Accept: application/json, text/event-stream" \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}'
```

---

## Transport & protocol

- **Endpoint**: `POST /mcp` (stateless Streamable HTTP via `@modelcontextprotocol/sdk`).
- **Required headers**:
  - `Authorization: Bearer ckdb_mcp_...`
  - `Content-Type: application/json`
  - `Accept: application/json, text/event-stream`
- **Unsupported HTTP methods**: `GET /mcp`, `DELETE /mcp`, and other non-`POST` methods return `405 Method Not Allowed` with `Allow: POST`. Subpaths under `/mcp/*` return `404`.
- **Body & input limits**: 1 MB JSON body limit (`413 Payload Too Large`), `maxToolInputElements: 200`.
- **Batching**: JSON-RPC batch arrays are rejected with `400 Bad Request` (JSON-RPC `-32600`).
- **Auth compatibility**: Uses static Bearer tokens. Automatic MCP OAuth 2.1 discovery and consent flows are out of scope.

---

## Authentication & authorization

### Token lifecycle

- Tokens are generated with 256 bits of entropy (`ckdb_mcp_<base64url>`).
- Only the **SHA-256 hash** (`token_hash`) and a safe display hint (`ckdb_mcp_…<last4>`) are stored in the PostgreSQL `mcp_tokens` table. The plaintext token is returned once on creation (`Cache-Control: no-store`) and never shown again.
- Tokens can optionally expire after `1` to `365` days. Expired tokens are rejected immediately with `401`.
- Revoking a token deletes its row and invalidates subsequent `/mcp` requests immediately (already-running async jobs continue to completion).
- `last_used_at` is updated at most once per 60 seconds per token.
- MCP tokens can **never** create, list, or revoke MCP tokens. Token management is restricted to the local Settings UI and `/api/mcp-tokens`.

### Scope matrix

Every token stores an explicit, non-empty, deduplicated array of scopes (there is no `*` wildcard).

| Scope | Privilege level | Capabilities unlocked |
|---|---|---|
| `hosts:read` | Read | `list_hosts`, `get_host`, `codeku://hosts` |
| `hosts:write` | **High privilege** | `check_unsaved_host`, `check_host`, `test_host_connection`, `create_host`, `prepare_host`, `delete_host` |
| `workspaces:read` | Read | `list_workspaces`, `get_workspace`, `list_workspace_events`, `codeku://workspaces`, `codeku://workspaces/{workspaceId}` |
| `workspaces:write` | Write | `create_workspace`, `delete_workspace` |
| `workspaces:exec` | **Guest admin** | `run_workspace_command` (runs as the workspace user, who has passwordless `sudo` inside the VM) |
| `projects:write` | **High privilege** | `create_project` (clones a repo and runs the AI setup agent inside the VM); also required when `create_workspace` includes `firstProjectRepoUrl` |
| `settings:read` | Read | `get_settings`, `codeku://settings` (masked credential hints only; never raw secrets) |
| `settings:write` | **High privilege** | `update_settings`, `test_gemini_api_key`, `test_claude_credential` (can modify AI credentials, models, and the global `agentPrompt`) |

#### UI scope presets

- **Read only**: `hosts:read`, `workspaces:read`, `settings:read`
- **Workspace operator**: `hosts:read`, `workspaces:read`, `workspaces:write`, `projects:write`, `workspaces:exec`
- **Full access**: all 8 scopes

### Discovery, non-disclosure & denial semantics

- **Least-privilege discovery**: `tools/list`, `resources/list`, and `resources/templates/list` only advertise items permitted by the token's scopes. If a token has zero readable resources (for example, a `settings:write`-only token), `resources/list` and `resources/templates/list` return empty arrays (`[]`) cleanly rather than `-32601`.
- **Direct unauthorized calls**:
  - Calling a known tool without its required scope returns an MCP tool error (`result.isError: true`) naming the missing scope.
  - Reading a known resource without its required scope returns JSON-RPC error `-32003` (`Forbidden`).
- **Write-only non-disclosure**: When a token calls a write tool without the matching `:read` scope, CodekuDevB0x returns only a minimal acknowledgement rather than full stored state:
  - `create_host` -> `{ id, name, templateStatus }` (and `HostNotReadyError` omits the detailed check payload)
  - `check_host` -> `{ hostId, ready, checkedAt }`
  - `test_host_connection` -> `{ hostId, ok }`
  - `create_workspace` -> `{ id, name, status }`
  - `create_project` -> `{ id, workspaceId, name, status }`
  - `update_settings` -> `{ updated: true, updatedFields }`
  - `test_gemini_api_key` / `test_claude_credential` -> `{ ok: true }` on success; sanitized failure message on error.
- **Zero raw secret exposure**: `tokenSecret`, `githubToken`, workspace `password`, `geminiApiKey`, `claudeCredential`, and stored MCP tokens are never returned by any MCP tool or resource.

---

## Tools reference (19 tools)

All tool results are returned as JSON text inside `content[0].text`.

### Hosts

| Tool | Scope | Parameters | Description & response |
|---|---|---|---|
| `list_hosts` | `hosts:read` | *(none)* | List all saved Proxmox hosts (`Host[]`, without `tokenSecret`). |
| `get_host` | `hosts:read` | `hostId` (string) | Fetch a single `Host` by ID. |
| `check_unsaved_host` | `hosts:write` | `baseUrl`, `tokenId`, `tokenSecret`, `node?`, `templateVmid=9000`, `bridge="vmbr0"`, `allowSelfSigned=false` | Run the 9-item Proxmox readiness checklist without saving (`HostCheck`). |
| `check_host` | `hosts:write` | `hostId` (string) | Re-run readiness checks on a saved host and update `lastCheck`. Returns `HostCheck` (or `{ hostId, ready, checkedAt }` without `hosts:read`). |
| `test_host_connection` | `hosts:write` | `hostId` (string) | Test Proxmox API reachability and version. Returns `{ ok, version }` / sanitized error (or `{ hostId, ok }` without `hosts:read`). |
| `create_host` | `hosts:write` | `name`, `baseUrl`, `tokenId`, `tokenSecret`, `node?`, `templateVmid=9000`, `bridge="vmbr0"`, `allowSelfSigned=false` | Run readiness checks and save a new host. Fails with `host_not_ready` if any check fails. |
| `prepare_host` | `hosts:write` | `hostId` (string) | Start async Ubuntu 24.04 cloud-init template creation. Returns `{ started: true, hostId }`. Poll `get_host` for `templateStatus`. |
| `delete_host` | `hosts:write` | `hostId` (string) | Delete a host with no remaining workspaces. Returns `{ deleted: true, hostId }`. |

### Workspaces

| Tool | Scope | Parameters | Description & response |
|---|---|---|---|
| `list_workspaces` | `workspaces:read` | *(none)* | List all workspaces and their projects (`Workspace[]`). |
| `get_workspace` | `workspaces:read` | `workspaceId` (string) | Fetch one `Workspace` (including `projects[]`) by ID. |
| `list_workspace_events` | `workspaces:read` | `workspaceId` (string), `afterId?` (int >= 0), `projectId?` (string), `limit?` (int `1..500`, default `100`) | Paginated snapshot of workspace/project events in ascending ID order. Returns `{ events, hasMore, nextAfterId }`. Pass `nextAfterId` as `afterId` to poll for newer events. |
| `create_workspace` | `workspaces:write` (+ `projects:write` if `firstProjectRepoUrl` is set) | `hostId`, `name`, `username="dev"`, `sshPublicKey?`, `password?`, `githubToken?`, `agentClis=[]`, `cores=2`, `memoryMb=4096`, `diskGb=20`, `firstProjectRepoUrl?` | Start async sandbox VM provisioning. Requires at least one of `sshPublicKey` or `password` (`12..128` chars, single line). |
| `delete_workspace` | `workspaces:write` | `workspaceId` (string) | Start async VM stop/purge and record cleanup. Returns `{ deleting: true, workspaceId }`. |
| `run_workspace_command` | `workspaces:exec` | `workspaceId` (string), `command` (`1..8000` chars, no NUL), `projectName?`, `workingDirectory?`, `timeoutSeconds?` (int `1..120`, default `30`) | Execute a shell command inside a running workspace VM via Proxmox guest agent. Returns `{ exitCode, stdout, stderr, truncated, timedOut, workingDirectory }`. |

### Projects

| Tool | Scope | Parameters | Description & response |
|---|---|---|---|
| `create_project` | `projects:write` | `workspaceId` (string), `repoUrl` (`https://github.com/OWNER/REPO`), `name?`, `instructions?` (max `4000` chars) | Queue cloning a GitHub repo into a running workspace and configuring its dev services with the setup agent. |

### Settings

| Tool | Scope | Parameters | Description & response |
|---|---|---|---|
| `get_settings` | `settings:read` | *(none)* | Read current setup-agent provider, models, available model lists, prompt, and masked credential hints (`Settings`). |
| `update_settings` | `settings:write` | `agentProvider?` (`"gemini" \| "claude"`), `geminiApiKey?`, `primaryModel?`, `fallbackModel?`, `claudeCredential?`, `claudePrimaryModel?`, `claudeFallbackModel?`, `agentPrompt?` (`string \| null`) | Update setup-agent settings. Omit a credential field to keep the stored value; pass `""` to clear it; pass `agentPrompt: null` to reset to the default prompt. |
| `test_gemini_api_key` | `settings:write` | `geminiApiKey?` (string) | Test the provided Gemini API key, or the stored key when omitted. |
| `test_claude_credential` | `settings:write` | `claudeCredential?` (string) | Test the provided Claude credential, or the stored credential when omitted. |

---

## Resources reference (4 resources)

All resources return `application/json`.

| Name | URI / Template | Scope | Payload |
|---|---|---|---|
| `hosts` | `codeku://hosts` | `hosts:read` | JSON array of all `Host` objects |
| `workspaces` | `codeku://workspaces` | `workspaces:read` | JSON array of all `Workspace` objects (with nested `projects`) |
| `workspace` | `codeku://workspaces/{workspaceId}` | `workspaces:read` | Single `Workspace` JSON object (`-32002` if not found) |
| `settings` | `codeku://settings` | `settings:read` | Current `Settings` JSON object (hints only) |

---

## `run_workspace_command` security & runtime behavior

- **Ownership verification**: Before executing, the server queries Proxmox (`findVm(vmid)`) and verifies the VM still exists and its name matches the workspace's name, preventing execution against a reused Proxmox VM ID.
- **Directory isolation**: `projectName` and `workingDirectory` are mutually exclusive. When `projectName` is given, the project must exist on that workspace and resolves to `/home/<username>/projects/<projectName>`. Commands run with `cd -- <dir> || exit 1` so a missing directory aborts before running the command.
- **Execution context & timeouts**: Commands run as the workspace user (`sudo -iu <username> bash -lc ...`) wrapped in an outer guest-side `timeout --kill-after=5s <timeoutSeconds>s` so timed-out commands and their child processes are terminated inside the VM (`timedOut: true` on exit code `124` or `137`).
- **Confidentiality & event logging**: Raw command text and stdout/stderr are returned **only** to the calling `workspaces:exec` agent (truncated to the last 16,000 characters per stream). Only a metadata-only `log` event (`MCP token "<name>" ran a workspace command (exit <code>, <seconds>s)`) is persisted to workspace events — never the command or its output.
- **Guest admin risk**: Because workspace users have passwordless `sudo` inside sandbox VMs, grant `workspaces:exec` only to trusted agents.

---

## Deployment, containers & network security

### Trust boundary

The web UI (`/`) and REST API (`/api/*`, including `/api/mcp-tokens`) have no user login and act as the trusted administrator interface. MCP scopes restrict callers reaching `/mcp` only.

- By default, `docker-compose.yaml` binds the app to `127.0.0.1:8787`.
- If you expose CodekuDevB0x behind a reverse proxy (Caddy, Nginx, Traefik, or Tailscale) for remote MCP agents, expose **only `/mcp`** over TLS and keep `/` and `/api/*` restricted to trusted local/admin access.

### Host, Origin & proxy environment variables

| Variable | Default | Purpose |
|---|---|---|
| `MCP_ALLOWED_HOSTS` | Loopback, Docker hostnames, container hostname, private LAN/Tailscale IPs, `*.local`/`*.internal`/`*.lan`/`*.home`/`*.arpa`/`*.ts.net` | Comma-separated trusted `Host` authorities for `/mcp` and `/api/mcp-tokens` (protects against DNS rebinding). Supports wildcards (`*.example.com`) or `*` behind a trusted proxy. |
| `MCP_ALLOWED_ORIGINS` | Same-origin requests to allowed hosts + local Vite dev origins (`:5173`) | Optional explicit comma-separated browser `Origin` allowlist (`scheme://host[:port]`). Cross-origin requests and `Origin: null` are always rejected with `403`. |
| `TRUST_PROXY` | *(unset)* | Express `trust proxy` setting (for example `loopback`, `1`, or a proxy IP/CIDR) when deployed behind a reverse proxy so per-IP auth-failure limits track real client IPs instead of the proxy's IP. |

### Proxmox SSRF guard

Proxmox host URLs (`baseUrl`) are validated at schema parse time and again at connection time via custom DNS lookup (`safeProxmoxLookup`) with `redirect: "error"`:

- Requires `https://` and rejects embedded URL credentials.
- Blocks loopback (`localhost`, `127.0.0.0/8`, `::1`, `0.0.0.0`, `::`) and link-local/cloud metadata (`169.254.0.0/16`, `fe80::/10`, including IPv4-mapped IPv6 forms).
- Permits private LAN (`10.0.0.0/8`, `172.16.0.0/12`, `192.168.0.0/16`) and Tailscale (`100.64.0.0/10`, `*.ts.net`) Proxmox hosts.
- Any legacy host saved with `http://` must be recreated using its Proxmox `https://` URL.

---

## Rate limits, audit logging & errors

### Rate & concurrency limits

- **Auth failures**: 30 failed attempts/min per client IP -> `429 Too Many Requests` (`Retry-After`).
- **General `/mcp` requests**: 120 requests/min per token (burst 20) -> `429 Too Many Requests` (`Retry-After`).
- **`run_workspace_command`**: 30 commands/min per token (burst 5) + max 2 concurrent commands per token + max 2 concurrent commands per workspace.

### Stdout audit logging

Every auth rejection, origin rejection, rate limit, batch rejection, tool call, and resource read emits one JSON line to server `stdout` using a strict field allowlist:

```json
{"id":"...","timestamp":"2026-12-28T04:23:09.102Z","event":"tool_call","outcome":"success","tokenId":"...","tokenName":"claude-laptop","operation":"list_workspace_events","resourceId":"ws_ml","durationMs":3}
```

Allowed fields: `id`, `timestamp`, `event`, `outcome`, `tokenId`, `tokenName`, `operation`, `resourceId`, `durationMs`, `errorCode`. Raw tool arguments, commands, outputs, prompts, credentials, and exception messages are never logged.

### Common error codes

| Layer | Code | Meaning |
|---|---|---|
| HTTP | `401` | Missing, malformed, unknown, revoked, or expired Bearer token (`WWW-Authenticate: Bearer`) |
| HTTP | `403` | Untrusted `Host` or `Origin` header |
| HTTP | `405` | Non-`POST` request to `/mcp` (`Allow: POST`) |
| HTTP | `406` / `415` | Missing `Accept: application/json, text/event-stream` or non-JSON `Content-Type` |
| HTTP | `413` | Request body exceeds 1 MB |
| HTTP | `429` | Per-IP auth-failure limit or per-token request rate limit exceeded |
| HTTP | `503` | Database unavailable during token authentication |
| JSON-RPC | `-32600` / `-32700` | Batch request rejected or invalid JSON |
| JSON-RPC | `-32002` | Resource not found |
| JSON-RPC | `-32003` | Forbidden resource read (missing required scope) |
| MCP Tool | `isError: true` | Missing tool scope, validation error, conflict, not found, exec rate/concurrency limit, or safe internal reference ID |

---

## Token management API & E2E verification

### REST endpoints (admin UI)

- `GET /api/mcp-tokens` -> `McpToken[]` (never returns `tokenHash` or plaintext)
- `POST /api/mcp-tokens` `{ name, scopes, expiresInDays?: 1..365 | null }` -> `201 { token, plainToken }` (`Cache-Control: no-store`)
- `DELETE /api/mcp-tokens/:id` -> `204`

### Repeatable MCP E2E suite

Run against a running server (`http://localhost:8787` by default, or `E2E_BASE_URL`):

```sh
npm --prefix server run e2e:mcp
```

This exercises host/origin validation (including LAN, Tailscale, and Docker hostnames), auth failures, token lifecycle, HTTP/JSON-RPC parser edge cases, scope discovery/denials, empty capability negotiation, write-only non-disclosure, SSRF blocking, rate limiting, and secret-canary checks, writing `mcp-e2e-report.json` (gitignored).

To also verify live `run_workspace_command` execution (echo, missing directory abort, and guest timeout termination) against a running Proxmox workspace VM:

```sh
E2E_WORKSPACE_ID=<workspace-id> npm --prefix server run e2e:mcp
```
