import { Router } from "express";
import { validateHostAndOrigin } from "./mcp-guard.js";
import { mcpTokenController } from "./mcp-token-controller.js";

export const mcpTokenRoutes = Router();

mcpTokenRoutes.use(validateHostAndOrigin);

mcpTokenRoutes.get("/", mcpTokenController.list);

mcpTokenRoutes.post("/", mcpTokenController.create);

mcpTokenRoutes.delete("/:id", mcpTokenController.delete);
