import dns from "node:dns/promises";
import net from "node:net";

/**
 * Enterprise Security Primitives:
 * 1. Sliding-window rate limiter (anti-brute-force & anti-scan-abuse)
 * 2. DNS-backed SSRF protection (blocks loopback, RFC1918, link-local & cloud metadata IPs)
 * 3. Safe client IP extraction
 */

interface Bucket {
  timestamps: number[];
}

const rateBuckets = new Map<string, Bucket>();

function normalizeIpCandidate(raw: string | null): string | null {
  if (!raw) return null;
  const candidate = raw.trim();
  return net.isIP(candidate) !== 0 ? candidate : null;
}

export function getClientIp(req: Request): string {
  const cfIp = normalizeIpCandidate(req.headers.get("cf-connecting-ip"));
  if (cfIp) return cfIp;
  const trueClientIp = normalizeIpCandidate(req.headers.get("true-client-ip"));
  if (trueClientIp) return trueClientIp;
  const realIp = normalizeIpCandidate(req.headers.get("x-real-ip"));
  if (realIp) return realIp;

  const xff = req.headers.get("x-forwarded-for");
  if (xff) {
    const parts = xff.split(",").map((s) => s.trim()).filter(Boolean);
    // Prefer the rightmost proxy-verified IP if multiple hops exist
    for (let i = parts.length - 1; i >= 0; i--) {
      const valid = normalizeIpCandidate(parts[i]);
      if (valid) return valid;
    }
  }
  return "127.0.0.1";
}

export function checkRateLimit(
  key: string,
  maxRequests: number,
  windowMs: number
): { allowed: boolean; remaining: number; retryAfterSeconds: number } {
  const now = Date.now();
  const cutoff = now - windowMs;
  const bucket = rateBuckets.get(key) || { timestamps: [] };
  bucket.timestamps = bucket.timestamps.filter((t) => t > cutoff);

  if (bucket.timestamps.length >= maxRequests) {
    const oldest = bucket.timestamps[0] || now;
    const retryAfterSeconds = Math.max(1, Math.ceil((oldest + windowMs - now) / 1000));
    rateBuckets.set(key, bucket);
    return { allowed: false, remaining: 0, retryAfterSeconds };
  }

  bucket.timestamps.push(now);
  rateBuckets.set(key, bucket);

  // Opportunistic memory cleanup when map grows
  if (rateBuckets.size > 2000) {
    for (const [k, b] of rateBuckets.entries()) {
      if (b.timestamps.every((t) => t <= cutoff)) rateBuckets.delete(k);
    }
  }

  return {
    allowed: true,
    remaining: Math.max(0, maxRequests - bucket.timestamps.length),
    retryAfterSeconds: 0,
  };
}

function isPrivateOrReservedIpv4(ip: string): boolean {
  const parts = ip.split(".").map((n) => parseInt(n, 10));
  if (parts.length !== 4 || parts.some((n) => Number.isNaN(n) || n < 0 || n > 255)) {
    return true;
  }
  const [a, b] = parts;
  if (a === 0 || a === 10 || a === 127) return true; // 0.0.0.0/8, 10.0.0.0/8, 127.0.0.0/8
  if (a === 169 && b === 254) return true; // Cloud metadata / link-local 169.254.0.0/16
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12
  if (a === 192 && b === 168) return true; // 192.168.0.0/16
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT 100.64.0.0/10
  if (a >= 224) return true; // Multicast / reserved
  return false;
}

function isPrivateOrReservedIpv6(ip: string): boolean {
  const lower = ip.toLowerCase();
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

const FORBIDDEN_HOST_RE =
  /(^|\.)(localhost|local|internal|lan|home\.arpa|arpa|intranet|corp|nip\.io|sslip\.io|xip\.io)$/i;

/**
 * Verifies a user-supplied domain is a genuine public internet host before
 * allowing headless Chromium to navigate to it (defends against SSRF).
 */
export async function assertSafePublicDomain(
  domain: string
): Promise<{ safe: boolean; reason?: string }> {
  if (!domain || domain.length > 190) {
    return { safe: false, reason: "Invalid domain length." };
  }
  if (net.isIP(domain) !== 0) {
    return { safe: false, reason: "Direct IP addresses are not permitted. Enter a storefront domain." };
  }
  if (FORBIDDEN_HOST_RE.test(domain)) {
    return { safe: false, reason: "Private or internal hostnames cannot be scanned." };
  }

  try {
    const records = await dns.lookup(domain, { all: true });
    if (!records || records.length === 0) {
      return { safe: false, reason: "Domain could not be resolved via public DNS." };
    }
    for (const rec of records) {
      if (rec.family === 4 && isPrivateOrReservedIpv4(rec.address)) {
        return { safe: false, reason: "Domain resolves to a restricted private network address." };
      }
      if (rec.family === 6 && isPrivateOrReservedIpv6(rec.address)) {
        return { safe: false, reason: "Domain resolves to a restricted IPv6 address." };
      }
    }
    return { safe: true };
  } catch {
    return {
      safe: false,
      reason: "Domain did not resolve via DNS. Check the spelling and try again.",
    };
  }
}

export function isLocalSandboxRequest(req: Request): boolean {
  if (process.env.ALLOW_LOCAL_BILLING_SIMULATOR === "true") return true;
  if (process.env.NEXT_PUBLIC_SUPABASE_URL) return false;
  const appUrl = (process.env.NEXT_PUBLIC_APP_URL || "").toLowerCase();
  if (appUrl && !appUrl.startsWith("http://localhost") && !appUrl.startsWith("http://127.0.0.1")) {
    return false;
  }
  const forwardedHost = (req.headers.get("x-forwarded-host") || "").split(",")[0].trim().toLowerCase();
  if (
    forwardedHost &&
    !forwardedHost.startsWith("localhost:") &&
    forwardedHost !== "localhost" &&
    !forwardedHost.startsWith("127.0.0.1:")
  ) {
    return false;
  }
  const host = (req.headers.get("host") || "").toLowerCase();
  return host.startsWith("localhost:") || host === "localhost" || host.startsWith("127.0.0.1:");
}
