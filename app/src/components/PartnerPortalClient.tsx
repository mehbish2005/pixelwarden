"use client";

import React, { useEffect, useState } from "react";
import Link from "next/link";
import { Check, Copy } from "lucide-react";
import type { PartnerReferral, UserProfile } from "@/lib/types";

interface PartnerPortalClientProps {
  user: UserProfile | null;
  initialPartner: {
    partnerCode: string;
    clicks: number;
    referrals: PartnerReferral[];
    monthlyRecurringUsd: number;
    pendingUsd?: number;
    payableUsd?: number;
    paidUsd?: number;
    voidedUsd?: number;
  } | null;
}

export function PartnerPortalClient({
  user,
  initialPartner,
}: PartnerPortalClientProps) {
  const [starterReferrals, setStarterReferrals] = useState(12);
  const [agencyReferrals, setAgencyReferrals] = useState(6);
  const [scaleReferrals, setScaleReferrals] = useState(2);

  const [partner, setPartner] = useState(initialPartner);
  const [desiredCode, setDesiredCode] = useState(
    user?.full_name?.toLowerCase().replace(/[^a-z0-9]/g, "").slice(0, 16) || ""
  );
  const [activating, setActivating] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [origin, setOrigin] = useState("https://pixelwarden.onrender.com");

  useEffect(() => {
    if (typeof window !== "undefined" && window.location?.origin) {
      setOrigin(window.location.origin);
    }
  }, []);

  const monthlyEarnings =
    starterReferrals * 49 * 0.35 +
    agencyReferrals * 99 * 0.35 +
    scaleReferrals * 299 * 0.35;
  const annualEarnings = monthlyEarnings * 12;

  const referralUrl = partner ? `${origin}/?ref=${partner.partnerCode}` : "";

  async function handleActivate(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    setActivating(true);
    try {
      const res = await fetch("/api/partners", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ partnerCode: desiredCode }),
      });
      const data = await res.json();
      if (!res.ok) {
        setError(data.error || "Could not activate partner code.");
      } else {
        setPartner(data.partner);
      }
    } catch {
      setError("Network error while activating partner account.");
    } finally {
      setActivating(false);
    }
  }

  function handleCopy() {
    if (!referralUrl) return;
    navigator.clipboard?.writeText(referralUrl).catch(() => {});
    setCopied(true);
    setTimeout(() => setCopied(false), 2000);
  }

  return (
    <div className="space-y-8">
      {/* Interactive 35% Recurring Calculator — Rounded Apple Bento */}
      <div className="grid grid-cols-1 gap-5 lg:grid-cols-12">
        <div className="rounded-[28px] border border-[#E4E4E7] bg-white p-8 lg:col-span-7">
          <div className="font-mono text-[11px] uppercase tracking-[0.12em] text-[#737373]">
            Commission Estimator · 35% Lifetime Recurring
          </div>
          <h2 className="mt-2 font-display text-[28px] font-medium tracking-[-0.025em] text-[#0A0A0A]">
            Model your recurring monthly payout
          </h2>
          <p className="mt-2 text-[14px] leading-relaxed text-[#52525B]">
            Paid monthly in USD via bank wire or Wise. Every signup via your
            link locks a 30-day HTTP-only referral cookie and credits 35% for as
            long as the customer remains subscribed.
          </p>

          <div className="mt-8 space-y-6">
            <div>
              <div className="flex flex-wrap items-baseline justify-between gap-2 text-[13px]">
                <span className="font-medium text-[#0A0A0A]">
                  Starter referrals ($49/mo &rarr; $17.15/mo each)
                </span>
                <span className="font-mono text-[14px] font-medium text-[#0A0A0A]">
                  {starterReferrals} accounts
                </span>
              </div>
              <input
                type="range"
                min={0}
                max={80}
                value={starterReferrals}
                onChange={(e) => setStarterReferrals(Number(e.target.value))}
                className="mt-2.5 w-full cursor-pointer accent-[#0A0A0A]"
              />
            </div>

            <div>
              <div className="flex flex-wrap items-baseline justify-between gap-2 text-[13px]">
                <span className="font-medium text-[#0A0A0A]">
                  Agency referrals ($99/mo &rarr; $34.65/mo each)
                </span>
                <span className="font-mono text-[14px] font-medium text-[#0A0A0A]">
                  {agencyReferrals} agencies
                </span>
              </div>
              <input
                type="range"
                min={0}
                max={40}
                value={agencyReferrals}
                onChange={(e) => setAgencyReferrals(Number(e.target.value))}
                className="mt-2.5 w-full cursor-pointer accent-[#0A0A0A]"
              />
            </div>

            <div>
              <div className="flex flex-wrap items-baseline justify-between gap-2 text-[13px]">
                <span className="font-medium text-[#0A0A0A]">
                  Scale referrals ($299/mo &rarr; $104.65/mo each)
                </span>
                <span className="font-mono text-[14px] font-medium text-[#0A0A0A]">
                  {scaleReferrals} enterprises
                </span>
              </div>
              <input
                type="range"
                min={0}
                max={20}
                value={scaleReferrals}
                onChange={(e) => setScaleReferrals(Number(e.target.value))}
                className="mt-2.5 w-full cursor-pointer accent-[#0A0A0A]"
              />
            </div>
          </div>
        </div>

        {/* Jet-Black Rounded Payout Readout */}
        <div className="flex flex-col justify-between rounded-[28px] bg-[#0A0A0A] p-8 text-white lg:col-span-5">
          <div>
            <div className="font-mono text-[11px] uppercase tracking-[0.12em] text-[#A3A3A3]">
              Projected Recurring Income
            </div>
            <div className="mt-5 font-display text-[56px] font-medium leading-none tracking-[-0.04em] text-white">
              ${monthlyEarnings.toFixed(0)}
              <span className="ml-1 font-mono text-[14px] font-normal text-[#A3A3A3]">
                / mo
              </span>
            </div>
            <div className="mt-3 font-mono text-[13px] text-[#D4D4D4]">
              ${annualEarnings.toLocaleString("en-US", { maximumFractionDigits: 0 })}{" "}
              annualized recurring revenue
            </div>
          </div>

          <div className="mt-8 rounded-2xl border border-[#242424] bg-[#141414] p-5 text-[13px] leading-relaxed text-[#A3A3A3]">
            Zero payout caps. Every YouTube tutorial, newsletter mention, or
            client onboarding checklist referencing the free audit generates
            tracked lifetime commissions.
          </div>
        </div>
      </div>

      {/* Live Partner Activation / Dashboard */}
      <div className="rounded-[28px] border border-[#E4E4E7] bg-white p-8">
        {!user ? (
          <div className="flex flex-col items-start justify-between gap-6 sm:flex-row sm:items-center">
            <div>
              <div className="font-mono text-[11px] uppercase tracking-[0.1em] text-[#737373]">
                INSTANT ENROLLMENT
              </div>
              <h2 className="mt-1.5 font-display text-[24px] font-medium tracking-[-0.02em] text-[#0A0A0A]">
                Generate your tracked partner link in 30 seconds
              </h2>
              <p className="mt-1.5 text-[14px] text-[#52525B]">
                Create a free PixelWarden workspace to claim your personal
                referral handle and unlock live attribution reporting.
              </p>
            </div>
            <Link
              href="/signup?next=/partners"
              className="inline-flex h-11 shrink-0 items-center justify-center rounded-full border border-[#0A0A0A] bg-[#0A0A0A] px-6 text-[13px] font-medium text-white transition-colors hover:bg-[#262626]"
            >
              Join Partner Program
            </Link>
          </div>
        ) : !partner ? (
          <div>
            <div className="font-mono text-[11px] uppercase tracking-[0.1em] text-[#737373]">
              CLAIM PARTNER HANDLE
            </div>
            <h2 className="mt-1.5 font-display text-[24px] font-medium tracking-[-0.02em] text-[#0A0A0A]">
              Activate your partner link
            </h2>
            <p className="mt-1.5 text-[13px] text-[#52525B]">
              Signed in as <span className="font-mono text-[#0A0A0A]">{user.email}</span>.
              Choose a clean handle for your referral URL (e.g.{" "}
              <span className="font-mono text-[#0A0A0A]">?ref=analyticsmania</span>).
            </p>
            <form
              onSubmit={handleActivate}
              className="mt-5 flex flex-col gap-3 sm:flex-row sm:items-center"
            >
              <input
                type="text"
                required
                minLength={3}
                maxLength={20}
                value={desiredCode}
                onChange={(e) => setDesiredCode(e.target.value)}
                placeholder="yourhandle"
                className="h-11 w-full max-w-[280px] rounded-full border border-[#D4D4D8] bg-white px-4 font-mono text-[13px] text-[#0A0A0A] focus:border-[#0A0A0A] focus:outline-none"
              />
              <button
                type="submit"
                disabled={activating}
                className="inline-flex h-11 cursor-pointer items-center justify-center rounded-full border border-[#0A0A0A] bg-[#0A0A0A] px-6 text-[13px] font-medium text-white transition-colors hover:bg-[#262626] disabled:opacity-60"
              >
                {activating ? "Activating..." : "Generate partner link"}
              </button>
            </form>
            {error && (
              <p className="mt-3 text-[13px] text-[#991B1B]">{error}</p>
            )}
          </div>
        ) : (
          <div className="space-y-6">
            <div className="flex flex-col justify-between gap-4 border-b border-[#E4E4E7] pb-6 md:flex-row md:items-center">
              <div>
                <div className="font-mono text-[11px] uppercase tracking-[0.1em] text-[#737373]">
                  Active Partner Link · 35% Lifetime Recurring
                </div>
                <div className="mt-1.5 break-all font-mono text-[15px] font-medium text-[#0A0A0A]">
                  {referralUrl}
                </div>
              </div>
              <button
                type="button"
                onClick={handleCopy}
                className="inline-flex h-10 shrink-0 cursor-pointer items-center gap-2 rounded-full border border-[#0A0A0A] bg-[#0A0A0A] px-5 text-[13px] font-medium text-white transition-colors hover:bg-[#262626]"
              >
                {copied ? (
                  <>
                    <Check className="h-3.5 w-3.5" />
                    <span>Link copied</span>
                  </>
                ) : (
                  <>
                    <Copy className="h-3.5 w-3.5" />
                    <span>Copy partner URL</span>
                  </>
                )}
              </button>
            </div>

            <div className="grid grid-cols-2 gap-4 sm:grid-cols-5">
              <div className="rounded-2xl border border-[#E4E4E7] bg-[#F3F3F1] p-5">
                <div className="font-mono text-[10px] uppercase tracking-[0.1em] text-[#737373]">
                  Tracked Visits
                </div>
                <div className="mt-1.5 font-display text-[28px] font-medium tracking-[-0.03em] text-[#0A0A0A]">
                  {partner.clicks}
                </div>
              </div>
              <div className="rounded-2xl border border-[#E4E4E7] bg-[#F3F3F1] p-5">
                <div className="font-mono text-[10px] uppercase tracking-[0.1em] text-[#737373]">
                  Pending Clearance
                </div>
                <div className="mt-1.5 font-display text-[28px] font-medium tracking-[-0.03em] text-[#92400E]">
                  ${Number(partner.pendingUsd ?? 0).toFixed(2)}
                </div>
              </div>
              <div className="rounded-2xl border border-[#E4E4E7] bg-[#F3F3F1] p-5">
                <div className="font-mono text-[10px] uppercase tracking-[0.1em] text-[#737373]">
                  Payable Net
                </div>
                <div className="mt-1.5 font-display text-[28px] font-medium tracking-[-0.03em] text-[#065F46]">
                  ${Number(partner.payableUsd ?? 0).toFixed(2)}
                </div>
              </div>
              <div className="rounded-2xl border border-[#E4E4E7] bg-[#F3F3F1] p-5">
                <div className="font-mono text-[10px] uppercase tracking-[0.1em] text-[#737373]">
                  Paid Out
                </div>
                <div className="mt-1.5 font-display text-[28px] font-medium tracking-[-0.03em] text-[#0A0A0A]">
                  ${Number(partner.paidUsd ?? 0).toFixed(2)}
                </div>
              </div>
              <div className="rounded-2xl bg-[#0A0A0A] p-5 text-white">
                <div className="font-mono text-[10px] uppercase tracking-[0.1em] text-[#A3A3A3]">
                  Verified Net Earned
                </div>
                <div className="mt-1.5 font-display text-[28px] font-medium tracking-[-0.03em] text-white">
                  ${partner.monthlyRecurringUsd.toFixed(2)}
                </div>
                {Number(partner.voidedUsd ?? 0) > 0 && (
                  <div className="mt-1 font-mono text-[10px] text-[#FCA5A5]">
                    ${Number(partner.voidedUsd).toFixed(2)} refunded/voided excluded
                  </div>
                )}
              </div>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
