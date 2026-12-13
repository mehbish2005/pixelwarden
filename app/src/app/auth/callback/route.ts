import { NextResponse } from "next/server";
import { sanitizeInternalRedirect } from "@/lib/redirects";
import { createSupabaseServerClient } from "@/lib/supabase/server";

/**
 * Handles Google OAuth 2.0, Email Verification, and Password Recovery callbacks from Supabase Auth.
 * Strictly sanitizes `next` via `sanitizeInternalRedirect` to block `/\evil.com` & open redirects.
 */
export async function GET(request: Request) {
  const { searchParams, origin } = new URL(request.url);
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
