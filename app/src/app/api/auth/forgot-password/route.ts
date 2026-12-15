import { NextResponse } from "next/server";
import { createLocalPasswordResetToken } from "@/lib/data";
import {
  createSupabaseServerClient,
  isSupabaseServerConfigured,
} from "@/lib/supabase/server";
import { sendTransactionalEmail } from "@/lib/mailer";
import {
  checkRateLimit,
  getClientIp,
  isLocalSandboxRequest,
} from "@/lib/security";

export async function POST(req: Request) {
  const ip = getClientIp(req);
  const rl = checkRateLimit(`auth:forgot:${ip}`, 5, 15 * 60 * 1000);
  if (!rl.allowed) {
    return NextResponse.json(
      { error: "Too many reset requests. Please try again later." },
      { status: 429, headers: { "Retry-After": String(rl.retryAfterSeconds) } }
    );
  }

  try {
    const body = await req.json();
    const email = String(body.email || "").trim().toLowerCase().slice(0, 180);
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      return NextResponse.json(
        { error: "Enter a valid email address." },
        { status: 400 }
      );
    }

    const configuredUrl = process.env.NEXT_PUBLIC_APP_URL?.trim();
    const reqOrigin = req.headers.get("origin") || "";
    const safeReqOrigin = /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/i.test(reqOrigin)
      ? reqOrigin
      : "https://pixelwarden.onrender.com";
    const origin = (configuredUrl || safeReqOrigin).replace(/\/+$/, "");

    if (isSupabaseServerConfigured()) {
      const supabase = await createSupabaseServerClient();
      if (!supabase) {
        return NextResponse.json(
          { error: "Authentication service unavailable." },
          { status: 503 }
        );
      }
      const { error } = await supabase.auth.resetPasswordForEmail(email, {
        redirectTo: `${origin}/auth/callback?next=/reset-password`,
      });
      if (error) {
        console.error("[Forgot Password Cloud Error]", error.message);
      }
      return NextResponse.json({
        message:
          "If an account exists for that email address, a password reset link has been sent.",
      });
    }

    // Local SQLite real single-use recovery token flow (SHA-256 stored, 30-min expiry)
    const { token } = createLocalPasswordResetToken(email);
    let localPreviewResetUrl: string | undefined;

    if (token) {
      const resetUrl = `${origin}/reset-password?token=${encodeURIComponent(token)}`;
      const mailRes = await sendTransactionalEmail({
        to: email,
        subject: "Reset your PixelWarden password",
        text: [
          `A password reset was requested for ${email}.`,
          "",
          `Open this single-use link within 30 minutes to choose a new password:`,
          resetUrl,
          "",
          "If you did not request this, you can safely ignore this email.",
        ].join("\n"),
      });

      // Only expose the reset link directly in response during explicit localhost preview when Brevo isn't configured
      if (!mailRes.sent && isLocalSandboxRequest(req)) {
        localPreviewResetUrl = resetUrl;
      }
    }

    return NextResponse.json({
      message:
        "If an account exists for that email address, a password reset link has been sent.",
      ...(localPreviewResetUrl ? { localPreviewResetUrl } : {}),
    });
  } catch {
    return NextResponse.json({ error: "Unable to process request." }, { status: 400 });
  }
}
