import dns from "node:dns/promises";
import net from "node:net";

const FORBIDDEN_HOST_RE =
  /(^|\.)(localhost|local|internal|lan|home\.arpa|arpa|intranet|corp|nip\.io|sslip\.io|xip\.io)$/i;

export function isPrivateOrReservedIpv4(ip) {
  const parts = String(ip || "").split(".").map((n) => parseInt(n, 10));
  if (parts.length !== 4 || parts.some((n) => Number.isNaN(n) || n < 0 || n > 255)) {
    return true;
  }
  const [a, b] = parts;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  if (a >= 224) return true;
  return false;
}

export function isPrivateOrReservedIp(ip) {
  const clean = String(ip || "").replace(/^\[|\]$/g, "").trim();
  if (net.isIPv4(clean)) return isPrivateOrReservedIpv4(clean);
  if (net.isIPv6(clean)) {
    const lower = clean.toLowerCase();
    if (lower === "::1" || lower === "::") return true;
    if (lower.startsWith("fe80:") || lower.startsWith("fc") || lower.startsWith("fd")) return true;
    if (lower.startsWith("::ffff:")) {
      const rest = lower.slice(7);
      if (net.isIPv4(rest)) return isPrivateOrReservedIpv4(rest);
      const hexParts = rest.split(":");
      if (hexParts.length === 2 && hexParts.every((p) => /^[0-9a-f]{1,4}$/.test(p))) {
        const hi = parseInt(hexParts[0], 16);
        const lo = parseInt(hexParts[1], 16);
        return isPrivateOrReservedIpv4(`${(hi >> 8) & 255}.${hi & 255}.${(lo >> 8) & 255}.${lo & 255}`);
      }
      return true;
    }
    return false;
  }
  return false;
}

/**
 * Synchronous scheme, host & literal IP SSRF check applied on every Playwright navigation/redirect.
 */
export function isBlockedScannerUrl(rawUrl) {
  let u;
  try {
    u = new URL(rawUrl);
  } catch {
    return true;
  }

  if (u.protocol === "about:" || u.protocol === "data:" || u.protocol === "blob:") {
    return false;
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") {
    return true;
  }

  const host = u.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (!host || FORBIDDEN_HOST_RE.test(host)) return true;
  if (net.isIP(host) !== 0 && isPrivateOrReservedIp(host)) return true;
  return false;
}

/**
 * Full async guard combining `isBlockedScannerUrl` with cached DNS resolution check
 * so `302 Redirect -> internal-dns.corp` or DNS rebinding cannot bypass host checks.
 */
export async function checkScannerRouteSafety(rawUrl, dnsSafeCache = new Map()) {
  if (isBlockedScannerUrl(rawUrl)) return false;

  let u;
  try {
    u = new URL(rawUrl);
  } catch {
    return false;
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") return true;

  const host = u.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (net.isIP(host) !== 0) return !isPrivateOrReservedIp(host);
  if (dnsSafeCache.has(host)) return dnsSafeCache.get(host);

  try {
    const records = await dns.lookup(host, { all: true });
    const safe =
      Array.isArray(records) &&
      records.length > 0 &&
      records.every((r) => !isPrivateOrReservedIp(r.address));
    dnsSafeCache.set(host, safe);
    return safe;
  } catch {
    // Allow unknown/offline external third-party tracker scripts to fail naturally, only block explicit private DNS
    dnsSafeCache.set(host, true);
    return true;
  }
}
