import type { NextFunction, Request, Response } from "express";
import { config } from "../../infrastructure/config.js";
import { logMcpAudit } from "./mcp-audit.js";

const localDomainSuffixes = [".localhost", ".local", ".internal", ".lan", ".home", ".arpa", ".ts.net"];

function rejectHost(response: Response): void {
  logMcpAudit({ event: "origin_rejected", outcome: "denied", errorCode: "untrusted_host" });
  response.status(403).json({
    message: "Untrusted Host header. If accessing via a custom domain, add it to MCP_ALLOWED_HOSTS.",
  });
}

function rejectOrigin(response: Response): void {
  logMcpAudit({ event: "origin_rejected", outcome: "denied", errorCode: "untrusted_origin" });
  response.status(403).json({ message: "Untrusted Origin header" });
}

function isPrivateIpv4(address: string): boolean {
  const parts = address.split(".");
  if (parts.length !== 4) return false;
  const octets = parts.map((part) => (/^\d+$/.test(part) ? Number(part) : -1));
  if (octets.some((octet) => octet < 0 || octet > 255)) return false;
  const [first = -1, second = -1] = octets;
  if (first === 10 || first === 127) return true;
  if (first === 172 && second >= 16 && second <= 31) return true;
  if (first === 192 && second === 168) return true;
  if (first === 100 && second >= 64 && second <= 127) return true;
  return false;
}

function isPrivateOrLocalHostname(hostname: string): boolean {
  const unbracketed = hostname.toLowerCase().replace(/^\[(.*)\]$/, "$1");
  if (!unbracketed) return false;
  if (unbracketed === "localhost" || unbracketed === "::1") return true;
  if (isPrivateIpv4(unbracketed)) return true;
  if (/^f[cd][0-9a-f]{2}:/i.test(unbracketed)) return true;
  if (!unbracketed.includes(".") && !unbracketed.includes(":") && /^[a-z0-9-]+$/.test(unbracketed)) return true;
  return localDomainSuffixes.some((suffix) => unbracketed.endsWith(suffix) && unbracketed.length > suffix.length);
}

function matchesHostPattern(hostname: string, rawHost: string, pattern: string): boolean {
  const normalizedPattern = pattern.toLowerCase();
  if (normalizedPattern === "*") return true;
  const unbracketed = hostname.toLowerCase().replace(/^\[(.*)\]$/, "$1");
  if (normalizedPattern.startsWith("*.")) {
    const suffix = normalizedPattern.slice(1);
    return unbracketed.endsWith(suffix) && unbracketed.length > suffix.length;
  }
  return (
    hostname.toLowerCase() === normalizedPattern ||
    unbracketed === normalizedPattern ||
    `[${unbracketed}]` === normalizedPattern ||
    rawHost.toLowerCase() === normalizedPattern
  );
}

function parseAuthority(rawHost: string): URL | undefined {
  if (!rawHost || /\s/.test(rawHost) || rawHost.includes("/") || rawHost.includes("@")) return undefined;
  let parsed: URL;
  try {
    parsed = new URL(`http://${rawHost}`);
  } catch {
    return undefined;
  }
  if (parsed.username || parsed.password || parsed.pathname !== "/" || parsed.search || parsed.hash || !parsed.hostname) {
    return undefined;
  }
  return parsed;
}

function isAllowedHost(parsedHost: URL, rawHost: string): boolean {
  if (config.mcpAllowedHosts.some((pattern) => matchesHostPattern(parsedHost.hostname, rawHost, pattern))) {
    return true;
  }
  if (!config.hasExplicitMcpAllowedHosts && isPrivateOrLocalHostname(parsedHost.hostname)) {
    return true;
  }
  return false;
}

function isAllowedOrigin(rawOrigin: string, parsedHost: URL): boolean {
  if (!rawOrigin.trim() || rawOrigin === "null") return false;
  let originUrl: URL;
  try {
    originUrl = new URL(rawOrigin);
  } catch {
    return false;
  }
  if (originUrl.protocol !== "http:" && originUrl.protocol !== "https:") return false;
  if (originUrl.username || originUrl.password || originUrl.pathname !== "/" || originUrl.search || originUrl.hash) {
    return false;
  }
  const normalizedOrigin = `${originUrl.protocol}//${originUrl.host}`.toLowerCase();
  if (config.mcpAllowedOrigins.includes(normalizedOrigin)) return true;
  if (config.hasExplicitMcpAllowedOrigins) return false;
  if (originUrl.host.toLowerCase() === parsedHost.host.toLowerCase()) return true;
  if (config.hasExplicitMcpAllowedHosts) {
    return config.mcpAllowedHosts.some((pattern) => matchesHostPattern(originUrl.hostname, originUrl.host, pattern));
  }
  return false;
}

export function validateHostAndOrigin(request: Request, response: Response, next: NextFunction): void {
  const rawHost = request.headers.host;
  const parsedHost = typeof rawHost === "string" ? parseAuthority(rawHost) : undefined;
  if (!parsedHost || typeof rawHost !== "string" || !isAllowedHost(parsedHost, rawHost)) {
    rejectHost(response);
    return;
  }

  const rawOrigin = request.headers.origin;
  if (rawOrigin !== undefined) {
    if (typeof rawOrigin !== "string" || !isAllowedOrigin(rawOrigin, parsedHost)) {
      rejectOrigin(response);
      return;
    }
  }

  next();
}
