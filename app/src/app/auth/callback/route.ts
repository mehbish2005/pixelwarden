import { NextResponse } from "next/server";
import { sanitizeInternalRedirect } from "@/lib/redirects";
import { createSupabaseServerClient } from "@/lib/supabase/server";

/**
 * Handles Google OAuth 2.0, Email Verification, and Password Recovery callbacks from Supabase Auth.
 * Strictly sanitizes `next` via `sanitizeInternalRedirect` to block `/\evil.com` & open redirects.
 */
function resolvePublicOrigin(request: Request): string {
  const configured = (process.env.NEXT_PUBLIC_APP_URL || "").trim().replace(/\/+$/, "");
  if (/^https?:\/\/[^/\s]+$/i.test(configured)) {
    return configured;
  }
  const forwardedHost = (request.headers.get("x-forwarded-host") || "")
    .split(",")[0]
    .trim();
  if (forwardedHost && !forwardedHost.startsWith("0.0.0.0")) {
    const proto =
      (request.headers.get("x-forwarded-proto") || "https").split(",")[0].trim() || "https";
    return `${proto}://${forwardedHost}`;
  }
  return new URL(request.url).origin;
}

export async function GET(request: Request) {
  const { searchParams } = new URL(request.url);
  const origin = resolvePublicOrigin(request);
  const code = searchParams.get("code");
  const safeNext = sanitizeInternalRedirect(searchParams.get("next"), "/dashboard");

  if (code) {
    const supabase = await createSupabaseServerClient();
    if (supabase) {
      const { error } = await supabase.auth.exchangeCodeForSession(code);
      if (!error) {
        return NextResponse.redirect(`${origin}${safeNext}`);
      }
    }
  }

  return NextResponse.redirect(`${origin}/login?error=auth_callback_failed`);
}
