import type { Request, Response } from "express";
import { projectService } from "./project-service.js";
import { createProjectBody } from "./project-schemas.js";

class ProjectController {
  create = async (request: Request<{ id: string }>, response: Response) => {
    response.status(202).json(await projectService.create(request.params.id, createProjectBody.parse(request.body)));
  };
}

export const projectController = new ProjectController();
