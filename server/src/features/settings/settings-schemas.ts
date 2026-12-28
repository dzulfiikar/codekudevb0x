import { z } from "zod";
import { optionalText } from "../../shared/validation.js";

const modelId = z.string().trim().min(1);

export const saveSettingsBody = z.object({
  agentProvider: z.enum(["gemini", "claude"]).optional(),
  geminiApiKey: z.string().trim().optional(),
  primaryModel: modelId.optional(),
  fallbackModel: modelId.nullable().optional(),
  claudeCredential: z.string().trim().optional(),
  claudePrimaryModel: modelId.optional(),
  claudeFallbackModel: modelId.nullable().optional(),
  agentPrompt: z.string().nullable().optional(),
});

export const testGeminiApiKeyBody = z.object({
  geminiApiKey: optionalText,
});

export const testClaudeCredentialBody = z.object({
  claudeCredential: optionalText,
});
