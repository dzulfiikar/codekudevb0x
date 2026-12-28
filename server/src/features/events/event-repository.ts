import { and, asc, eq, gt } from "drizzle-orm";
import { database } from "../../infrastructure/database/client.js";
import { events } from "../../infrastructure/database/schema.js";
import type { Event, EventBody, EventPage } from "../../shared/api-types.js";

class EventRepository {
  async create(workspaceId: string, projectId: string | null, body: EventBody): Promise<Event> {
    const at = new Date().toISOString();
    const [record] = await database
      .insert(events)
      .values({ workspaceId, projectId, type: body.type, payload: body, at })
      .returning({ id: events.id });
    if (!record) throw new Error("Event insert returned no row");
    return { ...body, id: record.id, workspaceId, projectId, at };
  }

  async listAfter(workspaceId: string, afterId: number): Promise<Event[]> {
    const records = await database
      .select()
      .from(events)
      .where(and(eq(events.workspaceId, workspaceId), gt(events.id, afterId)))
      .orderBy(asc(events.id));
    return records.map((record) => ({
      ...record.payload,
      id: record.id,
      workspaceId: record.workspaceId,
      projectId: record.projectId,
      at: record.at,
    }));
  }

  async listPage(
    workspaceId: string,
    options: { afterId?: number; projectId?: string; limit?: number },
  ): Promise<EventPage> {
    const limit = options.limit ?? 100;
    const conditions = [eq(events.workspaceId, workspaceId)];
    if (options.afterId !== undefined) conditions.push(gt(events.id, options.afterId));
    if (options.projectId !== undefined) conditions.push(eq(events.projectId, options.projectId));
    const rows = await database
      .select()
      .from(events)
      .where(and(...conditions))
      .orderBy(asc(events.id))
      .limit(limit + 1);
    const hasMore = rows.length > limit;
    const pageRows = hasMore ? rows.slice(0, limit) : rows;
    const pageEvents = pageRows.map((record) => ({
      ...record.payload,
      id: record.id,
      workspaceId: record.workspaceId,
      projectId: record.projectId,
      at: record.at,
    }));
    return {
      events: pageEvents,
      hasMore,
      nextAfterId: pageEvents.at(-1)?.id ?? (options.afterId ?? null),
    };
  }

  async deleteByWorkspace(workspaceId: string) {
    await database.delete(events).where(eq(events.workspaceId, workspaceId));
  }
}

export const eventRepository = new EventRepository();
