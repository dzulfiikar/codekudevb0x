import type { Request, Response } from "express";
import { workspaceService } from "./workspace-service.js";
import { createWorkspaceBody } from "./workspace-schemas.js";

class WorkspaceController {
  list = async (_request: Request, response: Response) => {
    response.json(await workspaceService.list());
  };

  get = async (request: Request<{ id: string }>, response: Response) => {
    response.json(await workspaceService.get(request.params.id));
  };

  create = async (request: Request, response: Response) => {
    response.status(202).json(await workspaceService.create(createWorkspaceBody.parse(request.body)));
  };

  delete = async (request: Request<{ id: string }>, response: Response) => {
    await workspaceService.delete(request.params.id);
    response.status(202).end();
  };
}

export const workspaceController = new WorkspaceController();
