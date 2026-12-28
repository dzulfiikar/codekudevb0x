import type { Request, Response } from "express";
import { settingsService } from "./settings-service.js";
import { saveSettingsBody, testClaudeCredentialBody, testGeminiApiKeyBody } from "./settings-schemas.js";

class SettingsController {
  get = async (_request: Request, response: Response) => {
    response.json(await settingsService.get());
  };

  save = async (request: Request, response: Response) => {
    response.json(await settingsService.save(saveSettingsBody.parse(request.body)));
  };

  testGeminiApiKey = async (request: Request, response: Response) => {
    response.json(await settingsService.testGeminiApiKey(testGeminiApiKeyBody.parse(request.body ?? {}).geminiApiKey));
  };

  testClaudeCredential = async (request: Request, response: Response) => {
    response.json(
      await settingsService.testClaudeCredential(testClaudeCredentialBody.parse(request.body ?? {}).claudeCredential),
    );
  };
}

export const settingsController = new SettingsController();
