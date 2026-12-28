import { eventBus } from "./event-bus.js";
import { eventRepository } from "./event-repository.js";
import { projectRepository } from "../projects/project-repository.js";
import { workspaceRepository } from "../workspaces/workspace-repository.js";
import type { Event, EventBody, EventPage } from "../../shared/api-types.js";
import { NotFoundError } from "../../shared/errors.js";
import type { CommandResult } from "../../shared/shell.js";

class EventService {
  async record(workspaceId: string, projectId: string | null, body: EventBody) {
    const event = await eventRepository.create(workspaceId, projectId, body);
    eventBus.publish(workspaceId, event);
    return event;
  }

  recordCommand(
    workspaceId: string,
    projectId: string | null,
    command: string,
    result: CommandResult,
  ) {
    return this.record(workspaceId, projectId, {
      type: "command",
      command,
      exitCode: result.exitCode,
      output: `${result.stdout}${result.stderr}`.slice(-4000),
    });
  }

  listAfter(workspaceId: string, afterId: number) {
    return eventRepository.listAfter(workspaceId, afterId);
  }

  async listPage(
    workspaceId: string,
    options: { afterId?: number; projectId?: string; limit?: number } = {},
  ): Promise<EventPage> {
    if (!(await workspaceRepository.findById(workspaceId))) throw new NotFoundError("Workspace not found");
    if (options.projectId !== undefined) {
      const project = await projectRepository.findById(options.projectId);
      if (!project || project.workspaceId !== workspaceId) {
        throw new NotFoundError("Project not found in this workspace");
      }
    }
    const requestedLimit = options.limit ?? 100;
    const limit = Number.isInteger(requestedLimit) ? Math.min(500, Math.max(1, requestedLimit)) : 100;
    return eventRepository.listPage(workspaceId, {
      afterId: options.afterId,
      projectId: options.projectId,
      limit,
    });
  }

  subscribe(workspaceId: string, listener: (event: Event) => void) {
    return eventBus.subscribe(workspaceId, listener);
  }

  deleteByWorkspace(workspaceId: string) {
    return eventRepository.deleteByWorkspace(workspaceId);
  }
}

export const eventService = new EventService();
