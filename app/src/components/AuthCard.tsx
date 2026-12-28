"use client";

import React, { useState } from "react";
import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { ArrowLeft, Eye, EyeOff } from "lucide-react";
import { BrandMark } from "./BrandMark";
import {
  createSupabaseBrowserClient,
  isSupabaseConfigured,
} from "@/lib/supabase/client";
import { sanitizeInternalRedirect } from "@/lib/redirects";
import { normalizePlanTier } from "@/lib/types";

interface AuthCardProps {
  mode: "login" | "signup" | "forgot" | "reset";
}

function GoogleGlyph() {
  return (
    <svg width="15" height="15" viewBox="0 0 24 24" aria-hidden="true">
      <path
        fill="#0A0A0A"
        d="M23.49 12.27c0-.79-.07-1.54-.2-2.27H12v4.3h6.45a5.52 5.52 0 0 1-2.39 3.62v3h3.87c2.26-2.08 3.56-5.15 3.56-8.65z"
      />
      <path
        fill="#0A0A0A"
        d="M12 24c3.24 0 5.95-1.07 7.93-2.91l-3.87-3c-1.07.72-2.45 1.15-4.06 1.15-3.12 0-5.77-2.11-6.72-4.95H1.28v3.1A12 12 0 0 0 12 24z"
      />
      <path
        fill="#52525B"
        d="M5.28 14.29A7.22 7.22 0 0 1 4.9 12c0-.8.14-1.57.38-2.29v-3.1H1.28A12 12 0 0 0 0 12c0 1.94.46 3.77 1.28 5.39l4-3.1z"
      />
      <path
        fill="#0A0A0A"
        d="M12 4.76c1.76 0 3.34.61 4.59 1.8l3.44-3.44C17.95 1.19 15.24 0 12 0A12 12 0 0 0 1.28 6.61l4 3.1C6.23 6.87 8.88 4.76 12 4.76z"
      />
    </svg>
  );
}

export function AuthCard({ mode }: AuthCardProps) {
  const searchParams = useSearchParams();
  const nextPath = searchParams.get("next") || "/dashboard";
  const pendingDomain = searchParams.get("domain") || "";
  const pendingPlan = searchParams.get("plan") || "";
  const resetToken = searchParams.get("token") || "";

  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [showPassword, setShowPassword] = useState(false);
  const [fullName, setFullName] = useState("");
  const [companyName, setCompanyName] = useState("");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [successMessage, setSuccessMessage] = useState<string | null>(null);
  const [localResetLink, setLocalResetLink] = useState<string | null>(null);
  const googleOAuthEnabled =
    isSupabaseConfigured() &&
    process.env.NEXT_PUBLIC_GOOGLE_OAUTH_ENABLED === "true";

  const preservedQuery = (() => {
    const qs = new URLSearchParams();
    if (pendingDomain) qs.set("domain", pendingDomain);
    if (pendingPlan) qs.set("plan", pendingPlan);
    const safeNext = sanitizeInternalRedirect(nextPath, "/dashboard");
    if (safeNext !== "/dashboard") qs.set("next", safeNext);
    const str = qs.toString();
    return str ? `?${str}` : "";
  })();

  function buildPostAuthTarget(): string {
    if (pendingPlan) {
      const normalized = normalizePlanTier(pendingPlan);
      if (normalized !== "free") {
        return `/dashboard?tab=billing&highlight=${normalized}&checkout=1`;
      }
    }
    if (pendingDomain) {
      return `/dashboard?addDomain=${encodeURIComponent(pendingDomain)}`;
    }
    return sanitizeInternalRedirect(nextPath, "/dashboard");
  }

  async function handleGoogleSignIn() {
    setError(null);
    if (!googleOAuthEnabled) return;

    const supabase = createSupabaseBrowserClient();
    if (!supabase) return;
    setLoading(true);
    const redirectTo = `${window.location.origin}/auth/callback?next=${encodeURIComponent(buildPostAuthTarget())}`;
    const { error: oauthErr } = await supabase.auth.signInWithOAuth({
      provider: "google",
      options: { redirectTo },
    });
    if (oauthErr) {
      setError(oauthErr.message);
      setLoading(false);
    }
  }

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    setSuccessMessage(null);
    setLocalResetLink(null);
    setLoading(true);

    try {
      if (mode === "forgot") {
        const res = await fetch("/api/auth/forgot-password", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ email }),
        });
        const data = await res.json();
        if (!res.ok) {
          setError(data.error || "Unable to send reset email.");
        } else {
          setSuccessMessage(data.message);
          if (data.localPreviewResetUrl) {
            setLocalResetLink(String(data.localPreviewResetUrl));
          }
        }
        setLoading(false);
        return;
      }

      if (mode === "reset") {
        if (password !== confirmPassword) {
          setError("Passwords do not match.");
          setLoading(false);
          return;
        }
        const res = await fetch("/api/auth/reset-password", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ password, token: resetToken }),
        });
        const data = await res.json();
        if (!res.ok) {
          setError(data.error || "Could not update password.");
        } else {
          setSuccessMessage(data.message || "Password updated. You can now sign in.");
          setPassword("");
          setConfirmPassword("");
        }
        setLoading(false);
        return;
      }

      const endpoint = mode === "signup" ? "/api/auth/signup" : "/api/auth/login";
      const res = await fetch(endpoint, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(
          mode === "signup"
            ? { email, password, fullName, companyName, nextPath: buildPostAuthTarget() }
            : { email, password }
        ),
      });
      const data = await res.json();

      if (!res.ok) {
        setError(data.error || "Authentication failed.");
        setLoading(false);
        return;
      }

      if (mode === "signup" && data.requiresEmailConfirmation) {
        setSuccessMessage(
          `Account created for ${email}. Check your inbox and click the confirmation link before signing in.`
        );
        setLoading(false);
        return;
      }

      window.location.assign(buildPostAuthTarget());
    } catch {
      setError("Network error while contacting authentication service.");
      setLoading(false);
    }
  }

  const heading =
    mode === "login"
      ? "Sign in to workspace"
      : mode === "signup"
        ? "Create workspace"
        : mode === "reset"
          ? "Set a new password"
          : "Reset password";

  const eyebrow =
    mode === "login"
      ? "WORKSPACE ACCESS"
      : mode === "signup"
        ? "NEW ACCOUNT"
        : "ACCOUNT RECOVERY";

  return (
    <div className="grid min-h-screen grid-cols-1 bg-white lg:grid-cols-12">
      {/* LEFT 50%: JET-BLACK MONOCHROME EDITORIAL TELEMETRY STAGE */}
      <aside className="hidden flex-col justify-between border-r border-[#1F1F1F] bg-[#0A0A0A] p-12 text-white lg:col-span-6 lg:flex xl:p-16">
        <div className="flex items-center justify-between">
          <Link href="/" className="inline-flex focus:outline-none">
            <BrandMark tone="light" size="md" animated />
          </Link>
          <span className="text-[12.5px] font-medium text-[#737373]">
            Ecommerce pixel QA
          </span>
        </div>

        <div className="my-auto py-10">
          <p className="text-[13px] font-medium text-[#A3A3A3]">
            External headless verification
          </p>
          <h2 className="mt-4 max-w-[460px] font-display text-[44px] font-medium leading-[1.03] tracking-[-0.035em] text-white xl:text-[52px]">
            Verify every pixel. Protect every dollar.
          </h2>
          <p className="mt-5 max-w-[440px] text-[15px] leading-[1.68] text-[#A3A3A3]">
            Automated real-browser inspection for GA4, Meta Pixel, store
            baselines, and Before/After client fix receipts across 1 to 50
            Shopify, WooCommerce, and custom storefronts.
          </p>

          {/* Rounded Monochrome Telemetry Signal Frame */}
          <div className="mt-10 rounded-[24px] border border-[#242424] bg-[#121212] p-6">
            <div className="flex items-center justify-between border-b border-[#222222] pb-3 font-mono text-[10px] uppercase tracking-[0.1em] text-[#737373]">
              <span>LIVE FUNNEL SIGNAL INTEGRITY</span>
              <span className="text-white">CHROMIUM V2.1</span>
            </div>
            <svg
              viewBox="0 0 420 112"
              className="mt-4 h-[112px] w-full"
              role="img"
              aria-label="Monochrome pixel signal integrity waveform"
            >
              <line x1="0" y1="24" x2="420" y2="24" stroke="#1E1E1E" strokeWidth="1" />
              <line x1="0" y1="56" x2="420" y2="56" stroke="#1E1E1E" strokeWidth="1" />
              <line x1="0" y1="88" x2="420" y2="88" stroke="#1E1E1E" strokeWidth="1" />
              <line
                x1="0"
                y1="56"
                x2="420"
                y2="56"
                stroke="#10B981"
                strokeWidth="1.2"
                strokeDasharray="4 4"
              />
              <path
                d="M 0 56 L 68 56 L 96 54 L 138 56 L 172 18 L 194 18 L 214 56 L 288 56 L 314 86 L 336 86 L 358 56 L 420 56"
                fill="none"
                stroke="#FFFFFF"
                strokeWidth="1.75"
                strokeLinecap="round"
                strokeLinejoin="round"
              />
              <circle cx="183" cy="18" r="4" fill="#F43F5E" />
              <circle cx="325" cy="86" r="4" fill="#F43F5E" />
              <text
                x="210"
                y="19"
                fill="#FDA4AF"
                fontSize="9"
                fontFamily="monospace"
                letterSpacing="0.06em"
              >
                2X META ATC SPIKE
              </text>
              <text
                x="230"
                y="104"
                fill="#FDA4AF"
                fontSize="9"
                fontFamily="monospace"
                letterSpacing="0.06em"
              >
                GA4 CONSENT BLACKOUT
              </text>
            </svg>
          </div>
        </div>

        {/* Bottom Rounded Stat Pills */}
        <div className="grid grid-cols-3 gap-3">
          {[
            { v: "0ms", l: "Store script load" },
            { v: "0 PII", l: "Shopper data touched" },
            { v: "1h–4h", l: "Priority SLA desk" },
          ].map((stat) => (
            <div
              key={stat.l}
              className="rounded-2xl border border-[#222222] bg-[#121212] p-4"
            >
              <div className="font-display text-[22px] font-medium tracking-[-0.02em] text-white">
                {stat.v}
              </div>
              <div className="mt-0.5 font-mono text-[10px] uppercase tracking-[0.06em] text-[#737373]">
                {stat.l}
              </div>
            </div>
          ))}
        </div>
      </aside>

      {/* RIGHT 50%: PURE WHITE ROUNDED FORM SURFACE */}
      <div className="flex flex-col justify-between bg-white px-6 py-8 sm:px-12 lg:col-span-6 lg:px-16 lg:py-12">
        <div className="flex items-center justify-between">
          <Link href="/" className="inline-flex focus:outline-none lg:hidden">
            <BrandMark tone="dark" size="sm" animated />
          </Link>
          <Link
            href="/"
            className="ml-auto inline-flex items-center gap-1.5 text-[13px] font-medium text-[#52525B] transition-colors hover:text-[#0A0A0A]"
          >
            <ArrowLeft className="h-3.5 w-3.5" strokeWidth={1.75} />
            <span>Back to overview</span>
          </Link>
        </div>

        <div className="mx-auto my-auto w-full max-w-[400px] py-10">
          <div className="font-mono text-[11px] uppercase tracking-[0.12em] text-[#737373]">
            {eyebrow}
          </div>
          <h1 className="mt-2 font-display text-[34px] font-medium tracking-[-0.03em] text-[#0A0A0A]">
            {heading}
          </h1>

          {pendingDomain && mode === "signup" && (
            <div className="mt-4 rounded-2xl border border-[#0A0A0A] bg-[#F7F7F5] px-4 py-2.5 font-mono text-[12px] text-[#0A0A0A]">
              Store queued for workspace: {pendingDomain}
            </div>
          )}

          {mode !== "forgot" && mode !== "reset" && googleOAuthEnabled && (
            <>
              <button
                type="button"
                onClick={handleGoogleSignIn}
                disabled={loading}
                className="mt-7 flex h-12 w-full cursor-pointer items-center justify-center gap-2.5 rounded-full border border-[#D4D4D8] bg-white px-4 text-[14px] font-medium text-[#0A0A0A] transition-colors hover:border-[#0A0A0A] hover:bg-[#F7F7F5] disabled:opacity-60"
              >
                <GoogleGlyph />
                <span>Continue with Google</span>
              </button>

              <div className="my-6 flex items-center gap-3">
                <div className="h-px flex-1 bg-[#E4E4E7]" />
                <span className="font-mono text-[10px] uppercase tracking-[0.12em] text-[#737373]">
                  or continue with email
                </span>
                <div className="h-px flex-1 bg-[#E4E4E7]" />
              </div>
            </>
          )}

          <form
            onSubmit={handleSubmit}
            className={mode === "forgot" || !googleOAuthEnabled ? "mt-7 space-y-4" : "space-y-4"}
          >
            {mode === "signup" && (
              <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                <div>
                  <label
                    htmlFor="auth-name"
                    className="block font-mono text-[11px] uppercase tracking-[0.08em] text-[#52525B]"
                  >
                    Full name
                  </label>
                  <input
                    id="auth-name"
                    type="text"
                    value={fullName}
                    onChange={(e) => setFullName(e.target.value)}
                    placeholder="Alex Morgan"
                    className="mt-1.5 h-11 w-full rounded-2xl border border-[#D4D4D8] bg-white px-4 text-[14px] text-[#0A0A0A] placeholder:text-[#A3A3A3] focus:border-[#0A0A0A] focus:outline-none"
                  />
                </div>
                <div>
                  <label
                    htmlFor="auth-company"
                    className="block font-mono text-[11px] uppercase tracking-[0.08em] text-[#52525B]"
                  >
                    Store or agency
                  </label>
                  <input
                    id="auth-company"
                    type="text"
                    value={companyName}
                    onChange={(e) => setCompanyName(e.target.value)}
                    placeholder="Optional"
                    className="mt-1.5 h-11 w-full rounded-2xl border border-[#D4D4D8] bg-white px-4 text-[14px] text-[#0A0A0A] placeholder:text-[#A3A3A3] focus:border-[#0A0A0A] focus:outline-none"
                  />
                </div>
              </div>
            )}

            {mode !== "reset" && (
              <div>
                <label
                  htmlFor="auth-email"
                  className="block font-mono text-[11px] uppercase tracking-[0.08em] text-[#52525B]"
                >
                  Work email
                </label>
                <input
                  id="auth-email"
                  type="email"
                  autoComplete="email"
                  required
                  value={email}
                  onChange={(e) => setEmail(e.target.value)}
                  placeholder="name@brand.com"
                  className="mt-1.5 h-11 w-full rounded-2xl border border-[#D4D4D8] bg-white px-4 text-[14px] text-[#0A0A0A] placeholder:text-[#A3A3A3] focus:border-[#0A0A0A] focus:outline-none"
                />
              </div>
            )}

            {mode !== "forgot" && (
              <div>
                <div className="flex items-center justify-between">
                  <label
                    htmlFor="auth-password"
                    className="block font-mono text-[11px] uppercase tracking-[0.08em] text-[#52525B]"
                  >
                    {mode === "reset" ? "New password" : "Password"}
                  </label>
                  {mode === "login" && (
                    <Link
                      href="/forgot-password"
                      className="text-[12px] text-[#52525B] underline underline-offset-4 transition-colors hover:text-[#0A0A0A]"
                    >
                      Forgot password?
                    </Link>
                  )}
                </div>
                <div className="relative mt-1.5">
                  <input
                    id="auth-password"
                    type={showPassword ? "text" : "password"}
                    autoComplete={
                      mode === "signup" || mode === "reset"
                        ? "new-password"
                        : "current-password"
                    }
                    required
                    minLength={8}
                    value={password}
                    onChange={(e) => setPassword(e.target.value)}
                    className="h-11 w-full rounded-2xl border border-[#D4D4D8] bg-white pl-4 pr-11 text-[14px] text-[#0A0A0A] focus:border-[#0A0A0A] focus:outline-none"
                  />
                  <button
                    type="button"
                    aria-label={showPassword ? "Hide password" : "Show password"}
                    onClick={() => setShowPassword((v) => !v)}
                    className="absolute right-3 top-1/2 -translate-y-1/2 cursor-pointer text-[#737373] transition-colors hover:text-[#0A0A0A]"
                  >
                    {showPassword ? (
                      <EyeOff className="h-4 w-4" strokeWidth={1.75} />
                    ) : (
                      <Eye className="h-4 w-4" strokeWidth={1.75} />
                    )}
                  </button>
                </div>
                {(mode === "signup" || mode === "reset") && (
                  <p className="mt-1.5 font-mono text-[11px] text-[#737373]">
                    Minimum 8 characters · Protected by Supabase Auth.
                  </p>
                )}
              </div>
            )}

            {mode === "reset" && (
              <div>
                <label
                  htmlFor="auth-confirm-password"
                  className="block font-mono text-[11px] uppercase tracking-[0.08em] text-[#52525B]"
                >
                  Confirm new password
                </label>
                <input
                  id="auth-confirm-password"
                  type={showPassword ? "text" : "password"}
                  autoComplete="new-password"
                  required
                  minLength={8}
                  value={confirmPassword}
                  onChange={(e) => setConfirmPassword(e.target.value)}
                  className="mt-1.5 h-11 w-full rounded-2xl border border-[#D4D4D8] bg-white px-4 text-[14px] text-[#0A0A0A] focus:border-[#0A0A0A] focus:outline-none"
                />
              </div>
            )}

            {error && (
              <div
                role="alert"
                className="rounded-2xl border border-[#FECACA] bg-[#FEF2F2] px-4 py-3 text-[13px] text-[#991B1B]"
              >
                {error}
              </div>
            )}

            {successMessage && (
              <div className="rounded-2xl border border-[#A7F3D0] bg-[#ECFDF5] px-4 py-3 text-[13px] text-[#065F46]">
                <div>{successMessage}</div>
                {localResetLink && (
                  <div className="mt-2">
                    <a
                      href={localResetLink}
                      className="font-mono text-[11.5px] font-semibold underline underline-offset-4"
                    >
                      Open local preview reset link &rarr;
                    </a>
                  </div>
                )}
              </div>
            )}

            <button
              type="submit"
              disabled={loading}
              className="mt-2 inline-flex h-12 w-full cursor-pointer items-center justify-center rounded-full border border-[#0A0A0A] bg-[#0A0A0A] px-5 text-[14px] font-medium text-white transition-colors hover:bg-[#262626] disabled:cursor-not-allowed disabled:opacity-60"
            >
              {loading
                ? "Please wait..."
                : mode === "forgot"
                  ? "Send reset link"
                  : mode === "reset"
                    ? "Update password"
                    : "Continue"}
            </button>
          </form>

          <div className="mt-7 border-t border-[#E4E4E7] pt-6 text-center text-[13px] text-[#52525B]">
            {mode === "login" && (
              <>
                New to PixelWarden?{" "}
                <Link
                  href={`/signup${preservedQuery}`}
                  className="font-medium text-[#0A0A0A] underline underline-offset-4 hover:text-[#52525B]"
                >
                  Create workspace
                </Link>
              </>
            )}
            {mode === "signup" && (
              <>
                Already have a workspace?{" "}
                <Link
                  href={`/login${preservedQuery}`}
                  className="font-medium text-[#0A0A0A] underline underline-offset-4 hover:text-[#52525B]"
                >
                  Sign in
                </Link>
              </>
            )}
            {(mode === "forgot" || mode === "reset") && (
              <Link
                href="/login"
                className="font-medium text-[#0A0A0A] underline underline-offset-4 hover:text-[#52525B]"
              >
                Return to sign in
              </Link>
            )}
          </div>
        </div>

        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-[#E4E4E7] pt-5 text-[12px] text-[#737373]">
          <span>Trouble accessing your workspace?</span>
          <Link
            href="/support"
            className="font-medium text-[#0A0A0A] underline underline-offset-4 hover:text-[#52525B]"
          >
            Contact engineering support
          </Link>
        </div>
      </div>
    </div>
  );
}
