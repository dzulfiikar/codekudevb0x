import { hostname as osHostname } from "node:os";
import { z } from "zod";

const environmentSchema = z.object({
  PORT: z.coerce.number().int().min(1).max(65535).default(8787),
  HOST: z.string().min(1).default("127.0.0.1"),
  DATABASE_URL: z.string().min(1).default("postgres://codeku:codeku@127.0.0.1:5433/codeku"),
  APP_SECRET: z
    .string({ error: "APP_SECRET must be at least 32 random bytes, base64 encoded" })
    .refine((value) => Buffer.from(value, "base64").length >= 32, "APP_SECRET must be at least 32 random bytes, base64 encoded"),
  MCP_ALLOWED_HOSTS: z.string().optional(),
  MCP_ALLOWED_ORIGINS: z.string().optional(),
  TRUST_PROXY: z.string().optional(),
});

const environment = environmentSchema.safeParse(process.env);
if (!environment.success) throw new Error(z.prettifyError(environment.error));

function parseCommaList(value: string | undefined) {
  if (!value) return [];
  return value
    .split(",")
    .map((entry) => entry.trim())
    .filter(Boolean);
}

const port = environment.data.PORT;
const host = environment.data.HOST;
const explicitAllowedHosts = parseCommaList(environment.data.MCP_ALLOWED_HOSTS);
const explicitAllowedOrigins = parseCommaList(environment.data.MCP_ALLOWED_ORIGINS);

const defaultAllowedHosts = new Set(["localhost", "127.0.0.1", "[::1]", "host.docker.internal", "gateway.docker.internal"]);
const containerHostname = osHostname().trim().toLowerCase();
if (containerHostname) defaultAllowedHosts.add(containerHostname);
if (host !== "0.0.0.0" && host !== "::") defaultAllowedHosts.add(host.toLowerCase());
for (const entry of explicitAllowedHosts) {
  defaultAllowedHosts.add(entry.toLowerCase());
}

const defaultAllowedOrigins = new Set([
  `http://localhost:${port}`,
  `http://127.0.0.1:${port}`,
  `http://[::1]:${port}`,
  "http://localhost:5173",
  "http://127.0.0.1:5173",
]);
for (const entry of explicitAllowedOrigins) {
  defaultAllowedOrigins.add(entry.replace(/\/+$/, "").toLowerCase());
}

function parseTrustProxy(value: string | undefined): string | number | boolean | undefined {
  if (!value) return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  if (trimmed === "true") return true;
  if (trimmed === "false") return false;
  if (/^\d+$/.test(trimmed)) return Number(trimmed);
  return trimmed;
}

export const config = {
  port,
  host,
  databaseUrl: environment.data.DATABASE_URL,
  appSecret: Buffer.from(environment.data.APP_SECRET, "base64"),
  mcpAllowedHosts: [...defaultAllowedHosts],
  mcpAllowedOrigins: [...defaultAllowedOrigins],
  hasExplicitMcpAllowedHosts: explicitAllowedHosts.length > 0,
  hasExplicitMcpAllowedOrigins: explicitAllowedOrigins.length > 0,
  trustProxy: parseTrustProxy(environment.data.TRUST_PROXY),
};
