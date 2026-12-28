import type { Request, Response } from "express";
import { createMcpTokenBody, mcpTokenService } from "./mcp-token-service.js";

class McpTokenController {
  list = async (_request: Request, response: Response) => {
    response.json(await mcpTokenService.list());
  };

  create = async (request: Request, response: Response) => {
    response.setHeader("Cache-Control", "no-store");
    response.status(201).json(await mcpTokenService.create(createMcpTokenBody.parse(request.body)));
  };

  delete = async (request: Request<{ id: string }>, response: Response) => {
    await mcpTokenService.delete(request.params.id);
    response.status(204).end();
  };
}

export const mcpTokenController = new McpTokenController();
