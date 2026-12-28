import { desc, eq } from "drizzle-orm";
import { database } from "../../infrastructure/database/client.js";
import { mcpTokens } from "../../infrastructure/database/schema.js";

export type McpTokenRecord = typeof mcpTokens.$inferSelect;

class McpTokenRepository {
  list() {
    return database.select().from(mcpTokens).orderBy(desc(mcpTokens.createdAt));
  }

  async findById(tokenId: string) {
    const [record] = await database.select().from(mcpTokens).where(eq(mcpTokens.id, tokenId));
    return record;
  }

  async findByHash(tokenHash: string) {
    const [record] = await database.select().from(mcpTokens).where(eq(mcpTokens.tokenHash, tokenHash));
    return record;
  }

  async create(values: typeof mcpTokens.$inferInsert) {
    const [record] = await database.insert(mcpTokens).values(values).returning();
    if (!record) throw new Error("MCP token insert returned no row");
    return record;
  }

  async delete(tokenId: string) {
    await database.delete(mcpTokens).where(eq(mcpTokens.id, tokenId));
  }

  async updateLastUsed(tokenId: string, lastUsedAt: string) {
    await database.update(mcpTokens).set({ lastUsedAt }).where(eq(mcpTokens.id, tokenId));
  }
}

export const mcpTokenRepository = new McpTokenRepository();
