/**
 * Strict same-origin relative redirect sanitizer (safe for both server and client).
 * Blocks protocol-relative ("//evil.com"), backslash tricks ("/\evil.com"),
 * control characters, and absolute external URLs by resolving against a synthetic origin.
 */
export function sanitizeInternalRedirect(
  raw: string | null | undefined,
  fallback = "/dashboard"
): string {
  const value = String(raw || "").trim();
  if (
    !value ||
    !value.startsWith("/") ||
    value.startsWith("//") ||
    value.includes("\\") ||
    /[\u0000-\u001f\u007f]/.test(value)
  ) {
    return fallback;
  }
  try {
    const sentinelOrigin = "https://pixelwarden.internal";
    const resolved = new URL(value, sentinelOrigin);
    if (resolved.origin !== sentinelOrigin || !resolved.pathname.startsWith("/")) {
      return fallback;
    }
    return `${resolved.pathname}${resolved.search}${resolved.hash}`;
  } catch {
    return fallback;
  }
}
