import { lookup as dnsLookup, type LookupAddress, type LookupAllOptions, type LookupOneOptions } from "node:dns";
import { Socket } from "node:net";

export function isBlockedProxmoxIp(ip: string): boolean {
  const normalized = ip.toLowerCase().replace(/^\[(.*)\]$/, "$1");
  if (normalized === "0.0.0.0" || normalized === "::" || normalized === "::1") return true;
  if (normalized.startsWith("127.") || normalized.startsWith("169.254.")) return true;
  if (/^fe[89ab][0-9a-f]:/i.test(normalized)) return true;
  if (normalized.startsWith("::ffff:")) {
    const mapped = normalized.slice("::ffff:".length);
    if (mapped.startsWith("127.") || mapped.startsWith("169.254.") || mapped === "0.0.0.0") return true;
    if (/^7f/i.test(mapped) || /^a9fe/i.test(mapped) || mapped === "0000:0000") return true;
  }
  return false;
}

function isBlockedProxmoxHostname(hostname: string): boolean {
  const normalized = hostname.toLowerCase().replace(/^\[(.*)\]$/, "$1");
  if (normalized === "localhost" || normalized.endsWith(".localhost")) return true;
  return isBlockedProxmoxIp(normalized);
}

export function findBlockedProxmoxUrlReason(rawUrl: string): string | undefined {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return "Enter a valid URL";
  }
  if (parsed.protocol !== "https:") return "Proxmox API URL must use https://";
  if (parsed.username || parsed.password) return "Proxmox API URL cannot include embedded credentials";
  if (isBlockedProxmoxHostname(parsed.hostname)) {
    return "Proxmox API URL cannot target loopback or link-local addresses";
  }
  return undefined;
}

export function isSafeProxmoxUrl(rawUrl: string): boolean {
  return findBlockedProxmoxUrlReason(rawUrl) === undefined;
}

type LookupCallback = (
  error: NodeJS.ErrnoException | null,
  address: string | LookupAddress[],
  family?: number,
) => void;

export function safeProxmoxLookup(
  hostname: string,
  options: LookupOneOptions | LookupAllOptions,
  callback: LookupCallback,
): void {
  if (options.all) {
    dnsLookup(hostname, options, (error, addresses) => {
      if (error) {
        callback(error, []);
        return;
      }
      if (addresses.some((entry) => isBlockedProxmoxIp(entry.address))) {
        callback(new Error("Proxmox API address resolved to a blocked loopback or link-local IP"), []);
        return;
      }
      callback(null, addresses);
    });
    return;
  }
  dnsLookup(hostname, options, (error, address, family) => {
    if (error) {
      callback(error, "");
      return;
    }
    if (isBlockedProxmoxIp(address)) {
      callback(new Error("Proxmox API address resolved to a blocked loopback or link-local IP"), "");
      return;
    }
    callback(null, address, family);
  });
}

export function isTcpPortOpen(ip: string, port: number, timeoutMilliseconds = 3000) {
  return new Promise<boolean>((resolve) => {
    const socket = new Socket();
    const finish = (isOpen: boolean) => {
      socket.destroy();
      resolve(isOpen);
    };
    socket.setTimeout(timeoutMilliseconds);
    socket.once("connect", () => finish(true));
    socket.once("timeout", () => finish(false));
    socket.once("error", () => finish(false));
    socket.connect(port, ip);
  });
}
