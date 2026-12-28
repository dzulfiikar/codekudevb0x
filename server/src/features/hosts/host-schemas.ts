import { z } from "zod";
import { findBlockedProxmoxUrlReason } from "../../shared/network.js";
import { optionalText } from "../../shared/validation.js";

export const createHostBody = z.object({
  name: z.string().trim().min(1).max(80),
  baseUrl: z.string().trim().url("Enter a valid HTTPS URL").superRefine((value, context) => {
    const reason = findBlockedProxmoxUrlReason(value);
    if (reason) context.addIssue({ code: "custom", message: reason });
  }),
  tokenId: z.string().trim().regex(/^[^@\s]+@[^!\s]+![^\s]+$/, "Token ID looks like user@realm!tokenname"),
  tokenSecret: z.string().trim().min(1),
  node: optionalText,
  templateVmid: z.coerce.number().int().min(100).default(9000),
  bridge: z.string().trim().min(1).default("vmbr0"),
  allowSelfSigned: z.boolean().default(false),
});

export const checkHostBody = createHostBody.omit({ name: true });
