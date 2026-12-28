import { createHash, randomBytes } from "node:crypto";
import { z } from "zod";
import type { CreateMcpTokenInput, CreatedMcpToken, McpScope, McpToken } from "../../shared/api-types.js";
import { NotFoundError } from "../../shared/errors.js";
import { isValidMcpScope, mcpScopeSchema } from "./mcp-scopes.js";
import { mcpTokenRepository, type McpTokenRecord } from "./mcp-token-repository.js";

export const createMcpTokenBody = z.object({
  name: z.string().trim().min(1, "Name is required").max(80, "Name can be at most 80 characters"),
  scopes: z.array(mcpScopeSchema).min(1, "Select at least one scope").transform((values) => [...new Set(values)]),
  expiresInDays: z.number().int("Expiration must be a whole number of days").min(1).max(365).nullable().optional(),
});

export type McpPrincipal = { tokenId: string; tokenName: string; scopes: McpScope[] };

type RateLimitResult = { allowed: boolean; retryAfterSeconds?: number };

type RateLimiterEntry = { tokens: number; updatedAt: number; lastSeenAt: number };

const maxRateLimiterEntries = 2000;
const staleEntryMilliseconds = 10 * 60_000;

class RateLimiter {
  private readonly entries = new Map<string, RateLimiterEntry>();

  constructor(
    private readonly capacity: number,
    private readonly refillPerMinute: number,
  ) {}

  private pruneStale(now: number) {
    for (const [key, entry] of this.entries) {
      if (now - entry.lastSeenAt > staleEntryMilliseconds) this.entries.delete(key);
    }
  }

  private refill(entry: RateLimiterEntry, now: number) {
    const elapsedMinutes = (now - entry.updatedAt) / 60_000;
    entry.tokens = Math.min(this.capacity, entry.tokens + elapsedMinutes * this.refillPerMinute);
    entry.updatedAt = now;
    entry.lastSeenAt = now;
  }

  private getOrCreate(key: string, now: number): RateLimiterEntry {
    const existing = this.entries.get(key);
    if (existing) return existing;
    if (this.entries.size >= maxRateLimiterEntries) this.pruneStale(now);
    if (this.entries.size >= maxRateLimiterEntries) {
      const oldestKey = this.entries.keys().next().value;
      if (oldestKey !== undefined) this.entries.delete(oldestKey);
    }
    const entry: RateLimiterEntry = { tokens: this.capacity, updatedAt: now, lastSeenAt: now };
    this.entries.set(key, entry);
    return entry;
  }

  private retryAfterSeconds(entry: RateLimiterEntry): number {
    return Math.max(1, Math.ceil(((1 - entry.tokens) / this.refillPerMinute) * 60));
  }

  check(key: string): RateLimitResult {
    const now = Date.now();
    const entry = this.getOrCreate(key, now);
    this.refill(entry, now);
    if (entry.tokens >= 1) return { allowed: true };
    return { allowed: false, retryAfterSeconds: this.retryAfterSeconds(entry) };
  }

  consume(key: string): RateLimitResult {
    const now = Date.now();
    const entry = this.getOrCreate(key, now);
    this.refill(entry, now);
    if (entry.tokens < 1) return { allowed: false, retryAfterSeconds: this.retryAfterSeconds(entry) };
    entry.tokens -= 1;
    return { allowed: true };
  }

  delete(key: string): void {
    this.entries.delete(key);
  }
}

const lastUsedThrottleMilliseconds = 60_000;
const maxLastUsedEntries = 2000;
const maxExecSlotsPerToken = 2;

function toMcpTokenResponse(record: McpTokenRecord): McpToken {
  return {
    id: record.id,
    name: record.name,
    tokenHint: record.tokenHint,
    scopes: [...record.scopes],
    expiresAt: record.expiresAt,
    lastUsedAt: record.lastUsedAt,
    createdAt: record.createdAt,
  };
}

class McpTokenService {
  private readonly lastUsedCache = new Map<string, number>();
  private readonly authFailureLimiter = new RateLimiter(30, 30);
  private readonly requestLimiter = new RateLimiter(20, 120);
  private readonly execLimiter = new RateLimiter(5, 30);
  private readonly execSlots = new Map<string, number>();

  async list(): Promise<McpToken[]> {
    const records = await mcpTokenRepository.list();
    return records.map(toMcpTokenResponse);
  }

  async create(input: CreateMcpTokenInput): Promise<CreatedMcpToken> {
    const plainToken = `ckdb_mcp_${randomBytes(32).toString("base64url")}`;
    const tokenHash = createHash("sha256").update(plainToken).digest("hex");
    const record = await mcpTokenRepository.create({
      id: crypto.randomUUID(),
      name: input.name,
      tokenHint: `ckdb_mcp_…${plainToken.slice(-4)}`,
      tokenHash,
      scopes: input.scopes,
      expiresAt: input.expiresInDays ? new Date(Date.now() + input.expiresInDays * 86_400_000).toISOString() : null,
      lastUsedAt: null,
      createdAt: new Date().toISOString(),
    });
    return { token: toMcpTokenResponse(record), plainToken };
  }

  async delete(tokenId: string): Promise<void> {
    const record = await mcpTokenRepository.findById(tokenId);
    if (!record) throw new NotFoundError("MCP token not found");
    await mcpTokenRepository.delete(tokenId);
    this.lastUsedCache.delete(tokenId);
    this.requestLimiter.delete(tokenId);
    this.execLimiter.delete(tokenId);
    this.execSlots.delete(tokenId);
  }

  async authenticateBearer(plainToken: string): Promise<McpPrincipal | null> {
    if (!plainToken.startsWith("ckdb_mcp_") || plainToken.length < 20) return null;
    const tokenHash = createHash("sha256").update(plainToken).digest("hex");
    const record = await mcpTokenRepository.findByHash(tokenHash);
    if (!record) return null;
    if (!Array.isArray(record.scopes) || record.scopes.length === 0 || !record.scopes.every(isValidMcpScope)) {
      return null;
    }
    if (record.expiresAt !== null) {
      const expiresAtMs = Date.parse(record.expiresAt);
      if (Number.isNaN(expiresAtMs) || Date.now() >= expiresAtMs) return null;
    }
    const now = Date.now();
    const lastTouchedAt = this.lastUsedCache.get(record.id);
    if (lastTouchedAt === undefined || now - lastTouchedAt >= lastUsedThrottleMilliseconds) {
      if (this.lastUsedCache.size >= maxLastUsedEntries) {
        const oldestKey = this.lastUsedCache.keys().next().value;
        if (oldestKey !== undefined) this.lastUsedCache.delete(oldestKey);
      }
      this.lastUsedCache.set(record.id, now);
      void mcpTokenRepository.updateLastUsed(record.id, new Date().toISOString()).catch(() => undefined);
    }
    return { tokenId: record.id, tokenName: record.name, scopes: [...record.scopes] };
  }

  checkAuthFailureAllowed(clientIp: string): RateLimitResult {
    return this.authFailureLimiter.check(clientIp);
  }

  recordAuthFailure(clientIp: string): void {
    this.authFailureLimiter.consume(clientIp);
  }

  isAuthFailureLimited(clientIp: string): RateLimitResult {
    return this.authFailureLimiter.check(clientIp);
  }

  checkRequestRateLimit(tokenId: string): RateLimitResult {
    return this.requestLimiter.consume(tokenId);
  }

  checkExecRateLimit(tokenId: string): RateLimitResult {
    return this.execLimiter.consume(tokenId);
  }

  tryAcquireExecSlot(tokenId: string): boolean {
    const current = this.execSlots.get(tokenId) ?? 0;
    if (current >= maxExecSlotsPerToken) return false;
    if (this.execSlots.size >= maxLastUsedEntries && !this.execSlots.has(tokenId)) {
      const oldestKey = this.execSlots.keys().next().value;
      if (oldestKey !== undefined) this.execSlots.delete(oldestKey);
    }
    this.execSlots.set(tokenId, current + 1);
    return true;
  }

  releaseExecSlot(tokenId: string): void {
    const current = this.execSlots.get(tokenId) ?? 0;
    if (current <= 1) this.execSlots.delete(tokenId);
    else this.execSlots.set(tokenId, current - 1);
  }
}

export const mcpTokenService = new McpTokenService();
