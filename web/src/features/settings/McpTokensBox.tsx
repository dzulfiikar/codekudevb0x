import {
  CheckCircleIcon,
  CopyIcon,
  TrashIcon,
  WarningIcon,
} from "@phosphor-icons/react";
import { useEffect, useState, type FormEvent } from "react";
import { toErrorMessage } from "../../shared/api-client";
import type { CreatedMcpToken, McpScope, McpToken } from "../../shared/api-types";
import { ErrorBox } from "../../shared/components/ErrorBox";
import { Field } from "../../shared/components/Field";
import { LoadingText } from "../../shared/components/LoadingText";
import { StatusLabel } from "../../shared/components/StatusLabel";
import { boxClass, boxHeaderClass, dangerButton, inputClass, primaryButton, secondaryButton, selectClass } from "../../shared/components/styles";
import { formatTimeAgo } from "../../shared/format";
import { useCopy } from "../../shared/use-copy";
import { useResource } from "../../shared/use-resource";
import { mcpTokensApi } from "./mcp-tokens-api";

const scopeDefinitions: { scope: McpScope; description: string; badge?: { tone: "attention" | "danger"; label: string } }[] = [
  { scope: "hosts:read", description: "List and inspect Proxmox hosts" },
  { scope: "hosts:write", description: "Add, check, prepare, and delete Proxmox hosts", badge: { tone: "attention", label: "High privilege" } },
  { scope: "workspaces:read", description: "List workspaces, projects, and paginated event history" },
  { scope: "workspaces:write", description: "Create and delete sandbox VMs" },
  { scope: "workspaces:exec", description: "Run shell commands inside running VMs (user has passwordless sudo)", badge: { tone: "danger", label: "Guest admin" } },
  { scope: "projects:write", description: "Clone repositories and run the AI setup agent in VMs", badge: { tone: "attention", label: "High privilege" } },
  { scope: "settings:read", description: "Read AI provider, model choices, prompt, and masked key hints" },
  { scope: "settings:write", description: "Change AI credentials, models, and global setup agent prompt", badge: { tone: "attention", label: "High privilege" } },
];

const allScopes = scopeDefinitions.map((definition) => definition.scope);

const scopePresets: { name: string; scopes: McpScope[] }[] = [
  { name: "Read only", scopes: ["hosts:read", "workspaces:read", "settings:read"] },
  { name: "Workspace operator", scopes: ["hosts:read", "workspaces:read", "workspaces:write", "projects:write", "workspaces:exec"] },
  { name: "Full access", scopes: allScopes },
];

const expiryOptions: { value: string; label: string }[] = [
  { value: "", label: "Never" },
  { value: "7", label: "7 days" },
  { value: "30", label: "30 days" },
  { value: "90", label: "90 days" },
  { value: "365", label: "365 days" },
];

const endpointUrl = `${window.location.origin}/mcp`;

function isExpired(token: McpToken): boolean {
  return token.expiresAt !== null && new Date(token.expiresAt).getTime() <= Date.now();
}

function CopyBar({ text, label }: { text: string; label: string }) {
  const { copyState, copy } = useCopy(text);
  return (
    <div className="flex items-center gap-2 rounded-md border border-line bg-inset py-1 pr-1 pl-3">
      <code className="min-w-0 flex-1 truncate font-mono text-xs text-text">{text}</code>
      <span role="status" className="text-xs text-muted">
        {copyState === "copied" ? "Copied" : ""}
      </span>
      <button type="button" onClick={() => void copy()} aria-label={label} className={`${secondaryButton} px-2 py-1`}>
        {copyState === "copied" ? (
          <CheckCircleIcon size={16} className="text-success" aria-hidden="true" />
        ) : (
          <CopyIcon size={16} aria-hidden="true" />
        )}
      </button>
      {copyState === "failed" && <span className="text-xs text-danger">Copy failed.</span>}
    </div>
  );
}

function CreatedTokenBanner({ created, onDone }: { created: CreatedMcpToken; onDone: () => void }) {
  return (
    <div role="alert" className="flex flex-col gap-3 rounded-md border border-warn/40 bg-warn/10 px-4 py-3">
      <div className="flex items-start gap-2">
        <WarningIcon size={16} className="mt-0.5 shrink-0 text-warn" aria-hidden="true" />
        <p className="m-0 text-sm">
          Save this token now. It is shown only once and cannot be recovered later; revoke it and create a new one if it is lost.
        </p>
      </div>
      <CopyBar text={created.plainToken} label="Copy new MCP token" />
      <div>
        <button type="button" className={secondaryButton} onClick={onDone}>
          Done
        </button>
      </div>
    </div>
  );
}

export function McpTokensBox() {
  const tokens = useResource(mcpTokensApi.list, "mcp-tokens");
  const [name, setName] = useState("");
  const [selectedScopes, setSelectedScopes] = useState<McpScope[]>([]);
  const [expiry, setExpiry] = useState("");
  const [isCreating, setIsCreating] = useState(false);
  const [createError, setCreateError] = useState<string>();
  const [createdToken, setCreatedToken] = useState<CreatedMcpToken>();
  const [confirmingRevokeId, setConfirmingRevokeId] = useState<string>();
  const [revokeError, setRevokeError] = useState<string>();
  const [isRevoking, setIsRevoking] = useState(false);

  const trimmedName = name.trim();
  const canSubmit = trimmedName.length >= 1 && trimmedName.length <= 80 && selectedScopes.length > 0 && !isCreating;

  useEffect(() => {
    return () => setCreatedToken(undefined);
  }, []);

  const clientConfig = JSON.stringify(
    {
      mcpServers: {
        codekudevb0x: {
          type: "http",
          url: endpointUrl,
          headers: { Authorization: "Bearer <YOUR_MCP_TOKEN>" },
        },
      },
    },
    null,
    2,
  );
  const { copyState, copy } = useCopy(clientConfig);

  async function createToken(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!canSubmit) return;
    setIsCreating(true);
    setCreateError(undefined);
    try {
      const response = await mcpTokensApi.create({
        name: trimmedName,
        scopes: selectedScopes,
        expiresInDays: expiry === "" ? null : Number(expiry),
      });
      setCreatedToken(response);
      setName("");
      setSelectedScopes([]);
      setExpiry("");
      await tokens.reload();
    } catch (caught) {
      setCreateError(toErrorMessage(caught));
    } finally {
      setIsCreating(false);
    }
  }

  async function revokeToken(token: McpToken) {
    setIsRevoking(true);
    setRevokeError(undefined);
    try {
      await mcpTokensApi.delete(token.id);
      setConfirmingRevokeId(undefined);
      if (createdToken?.token.id === token.id) setCreatedToken(undefined);
      await tokens.reload();
    } catch (caught) {
      setRevokeError(toErrorMessage(caught));
    } finally {
      setIsRevoking(false);
    }
  }

  const activeCount = tokens.data?.filter((token) => !isExpired(token)).length ?? 0;

  return (
    <section className={boxClass} aria-labelledby="mcp-tokens-title">
      <div className={boxHeaderClass}>
        <h2 id="mcp-tokens-title" className="m-0 text-sm font-semibold">
          MCP access
        </h2>
        {tokens.data && <StatusLabel tone="muted">{activeCount} tokens</StatusLabel>}
      </div>
      <div className="flex flex-col gap-6 p-4">
        <div className="flex flex-col gap-3">
          <h3 className="m-0 text-sm font-semibold">Endpoint and client setup</h3>
          <p className="m-0 text-sm text-muted">Connect an AI agent over Streamable HTTP at this endpoint:</p>
          <CopyBar text={endpointUrl} label="Copy MCP endpoint URL" />
          <details className="rounded-md border border-line">
            <summary className="cursor-pointer px-3 py-2 text-sm font-semibold focus-ring">Client configuration example</summary>
            <div className="flex flex-col gap-3 border-t border-line p-3">
              <pre className="m-0 overflow-x-auto rounded-md border border-line bg-inset p-3 font-mono text-xs leading-5 text-text">{clientConfig}</pre>
              <div className="flex items-center gap-2">
                <button type="button" onClick={() => void copy()} className={secondaryButton}>
                  {copyState === "copied" ? (
                    <CheckCircleIcon size={16} className="text-success" aria-hidden="true" />
                  ) : (
                    <CopyIcon size={16} aria-hidden="true" />
                  )}
                  {copyState === "copied" ? "Copied" : "Copy configuration"}
                </button>
                {copyState === "failed" && <span className="text-xs text-danger">Copy failed. Select the configuration and copy it by hand.</span>}
              </div>
            </div>
          </details>
          <p className="m-0 text-xs leading-[18px] text-muted">
            Static Bearer tokens work with any MCP client that supports Streamable HTTP headers. Keep the web UI and <code className="font-mono">/api/*</code> on a trusted local or
            admin network, and expose only <code className="font-mono">/mcp</code> if you connect remote agents.
          </p>
        </div>

        {createdToken && <CreatedTokenBanner created={createdToken} onDone={() => setCreatedToken(undefined)} />}

        <form noValidate onSubmit={(event) => void createToken(event)} className="flex flex-col gap-4">
          <h3 className="m-0 text-sm font-semibold">Create token</h3>
          <Field id="mcp-token-name" label="Token name" help="A label for this agent or machine, shown in the token list.">
            {(props) => (
              <input
                {...props}
                type="text"
                className={inputClass}
                value={name}
                onChange={(event) => {
                  setName(event.target.value);
                  setCreateError(undefined);
                }}
                placeholder="Claude Code laptop"
                maxLength={80}
                required
                autoComplete="off"
              />
            )}
          </Field>
          <fieldset className="m-0 border-0 p-0">
            <legend className="mb-2 text-sm font-semibold">Scope presets</legend>
            <div className="flex flex-wrap gap-2">
              {scopePresets.map((preset) => (
                <button
                  key={preset.name}
                  type="button"
                  className={secondaryButton}
                  onClick={() => setSelectedScopes([...preset.scopes])}
                  aria-pressed={preset.scopes.length === selectedScopes.length && preset.scopes.every((scope) => selectedScopes.includes(scope))}
                >
                  {preset.name}
                </button>
              ))}
            </div>
          </fieldset>
          <fieldset className="m-0 border-0 p-0">
            <legend className="mb-2 text-sm font-semibold">Scopes</legend>
            <div className="grid grid-cols-2 gap-2">
              {scopeDefinitions.map((definition) => (
                <label
                  key={definition.scope}
                  className="flex cursor-pointer items-start gap-2 rounded-md border border-line px-3 py-2 has-focus-visible:outline-2 has-focus-visible:outline-offset-2 has-focus-visible:outline-accent"
                >
                  <input
                    type="checkbox"
                    className="mt-0.5 size-4 shrink-0 accent-accent focus:outline-none"
                    checked={selectedScopes.includes(definition.scope)}
                    onChange={(event) => {
                      setSelectedScopes(
                        event.target.checked
                          ? [...selectedScopes, definition.scope]
                          : selectedScopes.filter((scope) => scope !== definition.scope),
                      );
                    }}
                  />
                  <span className="flex flex-col gap-1">
                    <span className="flex flex-wrap items-center gap-2">
                      <span className="font-mono text-xs">{definition.scope}</span>
                      {definition.badge && <StatusLabel tone={definition.badge.tone}>{definition.badge.label}</StatusLabel>}
                    </span>
                    <span className="text-xs leading-[18px] text-muted">{definition.description}</span>
                  </span>
                </label>
              ))}
            </div>
          </fieldset>
          <Field id="mcp-token-expiry" label="Expiration">
            {(props) => (
              <select {...props} className={selectClass} value={expiry} onChange={(event) => setExpiry(event.target.value)}>
                {expiryOptions.map((option) => (
                  <option key={option.label} value={option.value}>
                    {option.label}
                  </option>
                ))}
              </select>
            )}
          </Field>
          <div>
            <button type="submit" className={primaryButton} disabled={!canSubmit}>
              {isCreating ? "Creating" : "Create token"}
            </button>
          </div>
          {createError && <ErrorBox title="Token not created">{createError}</ErrorBox>}
        </form>

        <div className="flex flex-col gap-3">
          <h3 className="m-0 text-sm font-semibold">Active tokens</h3>
          {tokens.isLoading && <LoadingText>Loading MCP tokens</LoadingText>}
          {!tokens.isLoading && tokens.error && (
            <ErrorBox title="Could not load MCP tokens">
              {tokens.error}{" "}
              <button type="button" onClick={() => void tokens.reload()} className="focus-ring cursor-pointer rounded-sm bg-transparent p-0 font-semibold text-accent">
                Try again
              </button>
            </ErrorBox>
          )}
          {!tokens.isLoading && !tokens.error && tokens.data?.length === 0 && (
            <p className="m-0 text-sm text-muted">No MCP tokens yet. Create a scoped token to connect an AI agent.</p>
          )}
          {tokens.data?.map((token) => {
            const expired = isExpired(token);
            const isConfirming = confirmingRevokeId === token.id;
            return (
              <div key={token.id} className="flex flex-col gap-2 rounded-md border border-line px-4 py-3">
                <div className="flex flex-wrap items-center gap-3">
                  <span className="flex-1 text-sm font-semibold">{token.name}</span>
                  <span className="font-mono text-xs text-muted">{token.tokenHint}</span>
                  {expired ? <StatusLabel tone="danger">Expired</StatusLabel> : <StatusLabel tone="success">Active</StatusLabel>}
                  {isConfirming ? (
                    <span className="flex items-center gap-2">
                      <button type="button" className={dangerButton} onClick={() => void revokeToken(token)} disabled={isRevoking}>
                        {isRevoking ? "Revoking" : "Confirm revoke"}
                      </button>
                      <button type="button" className={secondaryButton} onClick={() => setConfirmingRevokeId(undefined)} disabled={isRevoking}>
                        Keep token
                      </button>
                    </span>
                  ) : (
                    <button type="button" className={dangerButton} onClick={() => setConfirmingRevokeId(token.id)}>
                      <TrashIcon size={16} aria-hidden="true" />
                      Revoke
                    </button>
                  )}
                </div>
                <ul className="m-0 flex list-none flex-wrap gap-2 p-0" aria-label={`${token.name} scopes`}>
                  {token.scopes.map((scope) => (
                    <li key={scope} className="rounded-md border border-line-muted bg-inset px-2 py-0.5 font-mono text-xs">
                      {scope}
                    </li>
                  ))}
                </ul>
                <p className="m-0 text-xs text-muted">
                  Created {formatTimeAgo(token.createdAt)} · {token.lastUsedAt ? `Last used ${formatTimeAgo(token.lastUsedAt)}` : "Never used"} ·{" "}
                  {token.expiresAt
                    ? `Expires ${new Date(token.expiresAt).toLocaleString("en-US", { dateStyle: "medium", timeStyle: "short" })}`
                    : "Expires never"}
                </p>
              </div>
            );
          })}
          {revokeError && <ErrorBox title="Token not revoked">{revokeError}</ErrorBox>}
        </div>
      </div>
    </section>
  );
}
