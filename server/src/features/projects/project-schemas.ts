import { z } from "zod";
import { githubRepositoryUrlPattern } from "../../shared/patterns.js";
import { optionalText } from "../../shared/validation.js";

export const createProjectBody = z.object({
  repoUrl: z.string().trim().regex(githubRepositoryUrlPattern, "Use https://github.com/OWNER/REPO"),
  name: optionalText,
  instructions: z.string().optional(),
});
