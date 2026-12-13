import { NextResponse } from "next/server";
import { completeLocalPasswordReset } from "@/lib/data";
import {
  createSupabaseServerClient,
  isSupabaseServerConfigured,
} from "@/lib/supabase/server";
import { checkRateLimit, getClientIp } from "@/lib/security";

/**
 * POST /api/auth/reset-password
 * Completes password recovery:
 * - Cloud (Supabase): verifies active recovery session & calls `supabase.auth.updateUser({ password })`.
 * - Local SQLite: verifies single-use SHA-256 token & expiry, writes fresh scrypt hash, and revokes token.
 */
export async function POST(req: Request) {
  const ip = getClientIp(req);
  const rl = checkRateLimit(`auth:reset:${ip}`, 10, 15 * 60 * 1000);
  if (!rl.allowed) {
    return NextResponse.json(
      { error: "Too many password reset attempts. Please try again later." },
      { status: 429, headers: { "Retry-After": String(rl.retryAfterSeconds) } }
    );
  }

  try {
    const body = await req.json();
    const newPassword = String(body.password || "").slice(0, 128);
    const token = String(body.token || "").trim();

    if (!newPassword || newPassword.length < 8) {
      return NextResponse.json(
        { error: "New password must be at least 8 characters long." },
        { status: 400 }
      );
    }

    if (isSupabaseServerConfigured()) {
      const supabase = await createSupabaseServerClient();
      if (!supabase) {
        return NextResponse.json(
          { error: "Authentication service unavailable." },
          { status: 503 }
        );
      }
      const {
        data: { user },
      } = await supabase.auth.getUser();
      if (!user) {
        return NextResponse.json(
          {
            error:
              "Recovery session expired or invalid. Please request a fresh password reset link.",
          },
          { status: 401 }
        );
      }
      const { error } = await supabase.auth.updateUser({ password: newPassword });
      if (error) {
        return NextResponse.json({ error: error.message }, { status: 400 });
      }
      return NextResponse.json({
        ok: true,
        message: "Password updated successfully. You can now sign in with your new password.",
      });
    }

    const res = completeLocalPasswordReset({ token, newPassword });
    if (!res.ok) {
      return NextResponse.json(
        { error: res.error || "Invalid or expired reset link." },
        { status: 400 }
      );
    }

    return NextResponse.json({
      ok: true,
      message: "Password updated successfully. You can now sign in with your new password.",
    });
  } catch {
    return NextResponse.json({ error: "Invalid request payload." }, { status: 400 });
  }
}
