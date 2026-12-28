import type { Request, Response } from "express";
import { hostService } from "./host-service.js";
import { checkHostBody, createHostBody } from "./host-schemas.js";

class HostController {
  list = async (_request: Request, response: Response) => {
    response.json(await hostService.list());
  };

  create = async (request: Request, response: Response) => {
    response.status(201).json(await hostService.create(createHostBody.parse(request.body)));
  };

  checkUnsavedHost = async (request: Request, response: Response) => {
    response.json(await hostService.checkUnsavedHost(checkHostBody.parse(request.body)));
  };

  delete = async (request: Request<{ id: string }>, response: Response) => {
    await hostService.delete(request.params.id);
    response.status(204).end();
  };

  testConnection = async (request: Request<{ id: string }>, response: Response) => {
    response.json(await hostService.testConnection(request.params.id));
  };

  checkSavedHost = async (request: Request<{ id: string }>, response: Response) => {
    response.json(await hostService.checkSavedHost(request.params.id));
  };

  startTemplatePreparation = async (request: Request<{ id: string }>, response: Response) => {
    await hostService.startTemplatePreparation(request.params.id);
    response.status(202).end();
  };
}

export const hostController = new HostController();
