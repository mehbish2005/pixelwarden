"use client";

import React, { useEffect, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import {
  AlertTriangle,
  ArrowRight,
  Check,
  CheckCircle2,
  Copy,
  Download,
  Printer,
  RefreshCw,
  X,
} from "lucide-react";
import {
  compareRetestAgainstBaseline,
  evaluateScanCoverage,
} from "@/lib/diagnostics";
import {
  buildDevTicket,
  formatStageLabel,
  getBugPresentation,
  type BugRiskCategory,
} from "@/lib/bug-playbook";
import {
  CHROME_WEB_STORE_URL,
  type ScanRecord,
  type TelemetryBug,
  type UserProfile,
} from "@/lib/types";

function getRiskPillClasses(category: BugRiskCategory): string {
  switch (category) {
    case "Revenue-Breaking":
      return "border-[#FCA5A5] bg-[#FEF2F2] text-[#991B1B]";
    case "Data Inflation":
      return "border-[#FCD34D] bg-[#FFFBEB] text-[#92400E]";
    case "Funnel Drop":
      return "border-[#FDBA74] bg-[#FFF7ED] text-[#9A3412]";
    case "Tag Failure":
      return "border-[#D4D4D8] bg-[#F4F4F5] text-[#27272A]";
    case "Baseline Drift":
      return "border-[#C4B5FD] bg-[#F5F3FF] text-[#5B21B6]";
    default:
      return "border-[#E4E4E7] bg-white text-[#52525B]";
  }
}

interface ReportClientProps {
  initialScan: ScanRecord;
  initialBaselineScan?: ScanRecord | null;
  user: UserProfile | null;
  shareToken?: string | null;
  ownerShareToken?: string | null;
}

function formatUtcTimestamp(iso: string, short = false): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "—";
  const formatted = new Intl.DateTimeFormat(
    "en-US",
    short
      ? {
          month: "short",
          day: "numeric",
          hour: "2-digit",
          minute: "2-digit",
          hour12: false,
          timeZone: "UTC",
        }
      : {
          month: "short",
          day: "numeric",
          year: "numeric",
          hour: "2-digit",
          minute: "2-digit",
          hour12: false,
          timeZone: "UTC",
        }
  ).format(d);
  return `${formatted} UTC`;
}

export function ReportClient({
  initialScan,
  initialBaselineScan = null,
  user,
  shareToken = null,
  ownerShareToken = null,
}: ReportClientProps) {
  const router = useRouter();
  const [scan, setScan] = useState<ScanRecord>(initialScan);
  const [baselineScan, setBaselineScan] = useState<ScanRecord | null>(
    initialBaselineScan
  );
  const [copied, setCopied] = useState(false);
  const [copiedSlack, setCopiedSlack] = useState(false);
  const [copiedBugKey, setCopiedBugKey] = useState<string | null>(null);
  const [retesting, setRetesting] = useState(false);
  const [retestError, setRetestError] = useState<string | null>(null);

  const isRunning = scan.status === "queued" || scan.status === "running";
  const proofShareSuffix = shareToken ? `&share=${encodeURIComponent(shareToken)}` : "";
  const proofImageUrl = `/api/proofs/${encodeURIComponent(scan.id)}${shareToken ? `?share=${encodeURIComponent(shareToken)}` : ""}`;
  const proofDownloadUrl = `/api/proofs/${encodeURIComponent(scan.id)}?download=1${proofShareSuffix}`;

  useEffect(() => {
    const shareParam =
      typeof window !== "undefined"
        ? new URLSearchParams(window.location.search).get("share")
        : null;
    const shareSuffix = shareParam ? `&share=${encodeURIComponent(shareParam)}` : "";
    const shareQuery = shareParam ? `?share=${encodeURIComponent(shareParam)}` : "";

    // Fast 800ms compact poll while running, then fetch full report immediately when finished
    if (isRunning) {
      const interval = setInterval(async () => {
        try {
          const compactRes = await fetch(`/api/scans/${scan.id}?compact=1${shareSuffix}`, {
            cache: "no-store",
          });
          if (!compactRes.ok) return;
          const compact = await compactRes.json();
          if (compact.status === "completed" || compact.status === "failed") {
            const fullRes = await fetch(`/api/scans/${scan.id}${shareQuery}`, {
              cache: "no-store",
            });
            if (!fullRes.ok) return;
            const data = await fullRes.json();
            if (data.scan) setScan(data.scan);
            if (data.baselineScan) setBaselineScan(data.baselineScan);
          }
        } catch {
          // Retry on next tick
        }
      }, 800);
      return () => clearInterval(interval);
    }

    // Phase 2 async Proof PNG pickup (fast 1s poll for up to 16s after verdict is live, stopping immediately if failed)
    if (
      scan.status === "completed" &&
      !scan.proof_png_url &&
      scan.summary?.proofStatus !== "failed"
    ) {
      let checks = 0;
      const pngTimer = setInterval(async () => {
        checks += 1;
        if (checks > 16) {
          clearInterval(pngTimer);
          return;
        }
        try {
          const compactRes = await fetch(`/api/scans/${scan.id}?compact=1${shareSuffix}`, {
            cache: "no-store",
          });
          if (!compactRes.ok) return;
          const compact = await compactRes.json();
          if (compact.hasProof && compact.proofPngUrl) {
            setScan((prev) => ({
              ...prev,
              proof_png_url: String(compact.proofPngUrl),
              summary: prev.summary
                ? { ...prev.summary, proofStatus: "attached", proofError: null }
                : prev.summary,
            }));
            clearInterval(pngTimer);
          } else if (compact.proofStatus === "failed") {
            setScan((prev) => ({
              ...prev,
              summary: prev.summary
                ? {
                    ...prev.summary,
                    proofStatus: "failed",
                    proofError: compact.proofError || "Proof PNG failed to attach",
                  }
                : prev.summary,
            }));
            clearInterval(pngTimer);
          }
        } catch {}
      }, 1000);
      return () => clearInterval(pngTimer);
    }
  }, [isRunning, scan.id, scan.status, scan.proof_png_url, scan.summary?.proofStatus]);

  function getShareableReportUrl() {
    if (typeof window === "undefined") return "";
    const effectiveToken = shareToken || ownerShareToken;
    if (effectiveToken) {
      return `${window.location.origin}/report/${encodeURIComponent(scan.id)}?share=${encodeURIComponent(effectiveToken)}`;
    }
    return `${window.location.origin}/report/${encodeURIComponent(scan.id)}`;
  }

  function handleCopyLink() {
    if (typeof window === "undefined") return;
    navigator.clipboard?.writeText(getShareableReportUrl()).catch(() => {});
    setCopied(true);
    setTimeout(() => setCopied(false), 2000);
  }

  function handleCopySlackSummary() {
    if (typeof window === "undefined") return;
    const cov = evaluateScanCoverage(scan);
    const crit = (scan.bugs || []).filter((b) => b.severity !== "warning");
    const lines = [
      `PixelWarden Release QA — ${scan.domain}`,
      `Verdict: ${cov.headline}`,
      ...(scan.summary?.targetUrl && scan.summary.isPreviewUrl
        ? [`Preview Link Audited: ${scan.summary.targetUrl}`]
        : []),
      `GA4: ${scan.summary?.ga4Ids?.join(", ") || "None"} (${scan.summary?.ga4HitCount || 0} accepted) | Meta: ${scan.summary?.metaIds?.join(", ") || "None"} (${scan.summary?.metaHitCount || 0} accepted)`,
      ...(cov.siteType === "ecommerce"
        ? [
            `Funnel: Product=${cov.productPageVerified ? "Yes" : "No"} | Cart=${cov.cartMutationVerified ? "Confirmed" : "Not confirmed"} | Checkout=${cov.checkoutInitiated ? "Reached" : "Not tested"}`,
          ]
        : [`Coverage: Landing=${cov.homepageLoaded ? "Yes" : "No"} | Secondary Page=${cov.secondaryPageVerified ? "Yes" : "No"}`]),
      ...(crit.length > 0
        ? [
            "",
            `Critical regressions (${crit.length}):`,
            ...crit.map(
              (b, idx) =>
                `${idx + 1}. [${b.stage}] ${b.code}${b.pixelId ? ` (${b.pixelId})` : ""} — ${b.detail}`
            ),
          ]
        : ["", "Critical regressions: 0"]),
      ...(cov.missingSteps.length > 0
        ? ["", `Coverage notes: ${cov.missingSteps.join("; ")}`]
        : []),
      "",
      `Full report & evidence: ${getShareableReportUrl()}`,
    ];
    navigator.clipboard?.writeText(lines.join("\n")).catch(() => {});
    setCopiedSlack(true);
    setTimeout(() => setCopiedSlack(false), 2200);
  }

  function handleCopyDevTicket(bug: TelemetryBug, key: string) {
    if (typeof window === "undefined") return;
    const ticket = buildDevTicket(scan.domain, bug, getShareableReportUrl());
    navigator.clipboard?.writeText(ticket).catch(() => {});
    setCopiedBugKey(key);
    setTimeout(() => {
      setCopiedBugKey((prev) => (prev === key ? null : prev));
    }, 2200);
  }

  async function handleRetest() {
    setRetesting(true);
    setRetestError(null);
    try {
      const shareQuery = shareToken ? `?share=${encodeURIComponent(shareToken)}` : "";
      const res = await fetch(`/api/scans/${scan.id}/retest${shareQuery}`, {
        method: "POST",
      });
      const data = await res.json();
      if (!res.ok) {
        setRetestError(data.error || "Could not start verification retest.");
        setRetesting(false);
        return;
      }
      const isOwner = Boolean(user && scan.user_id && user.id === scan.user_id);
      const nextShare =
        data.shareToken && !isOwner
          ? `?share=${encodeURIComponent(String(data.shareToken))}`
          : "";
      router.push(`/report/${data.scan.id}${nextShare}`);
    } catch {
      setRetestError("Network error while launching retest.");
      setRetesting(false);
    }
  }

  const coverage = evaluateScanCoverage(scan);
  const criticalBugs = (scan.bugs || []).filter((b) => b.severity !== "warning");
  const advisoryBugs = (scan.bugs || []).filter((b) => b.severity === "warning");
  const retestComparison =
    baselineScan && scan.status === "completed"
      ? compareRetestAgainstBaseline(baselineScan, scan)
      : null;
  const canRetest =
    scan.status === "completed" && !scan.id.startsWith("sample-");

  return (
    <div>
      {/* Jet-Black Editorial Diagnostic Banner */}
      <section className="border-b border-[#1F1F1F] bg-[#0A0A0A] text-white">
        <div className="mx-auto flex max-w-[1180px] flex-col justify-between gap-6 px-6 py-12 md:flex-row md:items-end">
          <div>
            <div className="flex flex-wrap items-center gap-3">
              <span className="font-mono text-[11px] uppercase tracking-[0.12em] text-[#A3A3A3]">
                TELEMETRY DOSSIER · {scan.id}
              </span>

              {scan.status === "completed" && coverage.verdict === "pass" && (
                <span className="inline-flex items-center rounded-full border border-[#10B981]/40 bg-[#064E3B]/60 px-3 py-0.5 font-mono text-[11px] font-medium text-[#6EE7B7]">
                  {coverage.headline}
                </span>
              )}
              {scan.status === "completed" && coverage.verdict === "fail" && (
                <span className="inline-flex items-center rounded-full border border-[#F43F5E]/40 bg-[#7F1D1D]/60 px-3 py-0.5 font-mono text-[11px] font-medium text-[#FDA4AF]">
                  {coverage.headline}
                </span>
              )}
              {scan.status === "completed" &&
                (coverage.verdict === "partial" ||
                  coverage.verdict === "unverified") && (
                  <span className="inline-flex items-center rounded-full border border-[#F59E0B]/40 bg-[#78350F]/60 px-3 py-0.5 font-mono text-[11px] font-medium text-[#FDE68A]">
                    {coverage.headline}
                  </span>
                )}
              {isRunning && (
                <span className="inline-flex items-center rounded-full border border-[#52525B] bg-[#1A1A1A] px-3 py-0.5 font-mono text-[11px] font-medium text-white">
                  IN PROGRESS · HEADLESS CHROMIUM
                </span>
              )}
              {scan.status === "failed" && (
                <span className="inline-flex items-center rounded-full border border-[#F43F5E]/40 bg-[#7F1D1D]/60 px-3 py-0.5 font-mono text-[11px] font-medium text-[#FDA4AF]">
                  SCAN ERROR
                </span>
              )}
            </div>

            <div className="flex flex-wrap items-center gap-3">
              {scan.id.startsWith("sample-") && (
                <span className="inline-flex items-center rounded-full border border-[#F59E0B]/40 bg-[#78350F]/60 px-3 py-0.5 font-mono text-[11px] font-medium text-[#FDE68A]">
                  ILLUSTRATIVE DEMO REPORT
                </span>
              )}
              <h1 className="mt-4 w-full font-display text-[32px] font-medium tracking-[-0.03em] text-white sm:text-[44px]">
                {scan.domain}
              </h1>
            </div>
            <p className="mt-1.5 font-mono text-[12px] text-[#737373]">
              {scan.id.startsWith("sample-") ? "Illustrative scenario · " : "Captured "}
              {formatUtcTimestamp(scan.completed_at || scan.created_at)}
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2.5 print:hidden">
            {canRetest && (
              <button
                type="button"
                onClick={handleRetest}
                disabled={retesting}
                className={`inline-flex h-10 cursor-pointer items-center gap-2 rounded-full border px-4 text-[13px] font-semibold transition-colors disabled:opacity-60 ${
                  coverage.verdict === "fail"
                    ? "border-[#10B981] bg-[#10B981] text-[#052E1F] hover:bg-[#34D399]"
                    : "border-[#333333] bg-[#141414] text-white hover:border-white"
                }`}
              >
                <RefreshCw
                  className={`h-3.5 w-3.5 ${retesting ? "animate-spin" : ""}`}
                  strokeWidth={2}
                />
                <span>
                  {retesting
                    ? "Launching retest..."
                    : coverage.verdict === "fail"
                      ? "Retest & Verify Fix"
                      : "Re-run live check"}
                </span>
              </button>
            )}

            <button
              type="button"
              onClick={handleCopyLink}
              className="inline-flex h-10 cursor-pointer items-center gap-2 rounded-full border border-[#333333] bg-[#141414] px-4 text-[13px] font-medium text-white transition-colors hover:border-white"
            >
              {copied ? (
                <>
                  <Check className="h-3.5 w-3.5 text-[#10B981]" strokeWidth={2} />
                  <span>
                    {retestComparison?.status === "resolved"
                      ? "Receipt URL copied"
                      : "Report URL copied"}
                  </span>
                </>
              ) : (
                <>
                  <Copy className="h-3.5 w-3.5" strokeWidth={1.75} />
                  <span>
                    {retestComparison?.status === "resolved"
                      ? "Copy Fix Receipt"
                      : "Copy share link"}
                  </span>
                </>
              )}
            </button>

            {retestComparison?.status === "resolved" && (
              <button
                type="button"
                onClick={() => window.print()}
                className="inline-flex h-10 cursor-pointer items-center gap-2 rounded-full border border-[#333333] bg-[#141414] px-4 text-[13px] font-medium text-white transition-colors hover:border-white"
              >
                <Printer className="h-3.5 w-3.5" strokeWidth={1.75} />
                <span>Print / PDF Receipt</span>
              </button>
            )}

            {scan.proof_png_url && (
              <a
                href={proofDownloadUrl}
                className="inline-flex h-10 items-center gap-2 rounded-full border border-[#333333] bg-[#141414] px-4 text-[13px] font-medium text-white transition-colors hover:border-white"
              >
                <Download className="h-3.5 w-3.5" strokeWidth={1.75} />
                <span>Download Proof PNG</span>
              </a>
            )}

            <Link
              href={
                user
                  ? "/dashboard"
                  : `/signup?scan=${encodeURIComponent(scan.id)}&domain=${encodeURIComponent(scan.domain)}`
              }
              className="inline-flex h-10 items-center gap-1.5 rounded-full border border-white bg-white px-5 text-[13px] font-semibold text-[#0A0A0A] transition-colors hover:bg-[#E5E5E5]"
            >
              <span>Monitor store</span>
              <ArrowRight className="h-3.5 w-3.5" strokeWidth={1.75} />
            </Link>
          </div>
        </div>
      </section>

      <div className="mx-auto max-w-[1180px] px-6 py-12">
        {retestError && (
          <div className="mb-6 rounded-2xl border border-[#FECACA] bg-[#FEF2F2] px-5 py-3.5 text-[13px] text-[#991B1B]">
            {retestError}
          </div>
        )}

        {isRunning && (
          <div className="rounded-[28px] border border-[#E4E4E7] bg-[#F5F5F4] p-8">
            <div className="flex items-center gap-3">
              <RefreshCw
                className="h-4 w-4 animate-spin text-[#0A0A0A]"
                strokeWidth={1.75}
              />
              <h2 className="font-display text-[18px] font-medium text-[#0A0A0A]">
                Running live Chromium inspection on {scan.domain}
              </h2>
            </div>
            <p className="mt-2 text-[14px] text-[#52525B]">
              Typical completion time is 20 to 40 seconds. This dossier refreshes
              automatically as soon as the browser finishes the funnel check.
            </p>

            <div className="mt-6 grid grid-cols-1 gap-3 font-mono text-[12px] sm:grid-cols-4">
              {[
                "01. Load storefront homepage",
                "02. Accept cookie consent banner",
                "03. Open live product page",
                "04. Trigger Add-to-Cart, Checkout & capture pixels",
              ].map((step) => (
                <div
                  key={step}
                  className="rounded-2xl border border-[#E4E4E7] bg-white px-4 py-3 text-[#52525B]"
                >
                  {step}
                </div>
              ))}
            </div>
          </div>
        )}

        {scan.status === "failed" && (
          <div className="rounded-[28px] border border-[#FECACA] bg-[#FEF2F2] p-7">
            <h2 className="font-display text-[18px] font-medium text-[#991B1B]">
              Browser inspection could not complete
            </h2>
            <p className="mt-2 text-[14px] text-[#7F1D1D]">
              {scan.error_message ||
                "The storefront blocked automated requests or timed out before completing funnel verification."}
            </p>
            <div className="mt-5 flex flex-wrap gap-3">
              <Link
                href="/#audit"
                className="inline-flex h-10 items-center rounded-full border border-[#0A0A0A] bg-[#0A0A0A] px-5 text-[13px] font-medium text-white hover:bg-[#262626]"
              >
                Try another domain
              </Link>
              <Link
                href="/support"
                className="inline-flex h-10 items-center rounded-full border border-[#991B1B] bg-white px-5 text-[13px] font-medium text-[#991B1B] hover:bg-[#FEF2F2]"
              >
                Request manual engineering check
              </Link>
            </div>
          </div>
        )}

        {scan.status === "completed" && (
          <>
            {/* BEFORE / AFTER CLIENT RESOLUTION RECEIPT ("Find It, Explain It, Prove The Fix") */}
            {baselineScan && retestComparison && (
              <div
                className={`mb-6 rounded-[28px] border p-6 sm:p-8 ${
                  retestComparison.status === "resolved"
                    ? "border-[#10B981]/40 bg-[#0A0A0A] text-white"
                    : retestComparison.status === "inconclusive"
                      ? "border-[#FDE68A] bg-[#FFFBEB] text-[#0A0A0A]"
                      : "border-[#FECACA] bg-[#FEF2F2] text-[#0A0A0A]"
                }`}
              >
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <div className="flex flex-wrap items-center gap-2.5">
                    {retestComparison.status === "resolved" ? (
                      <span className="inline-flex items-center gap-1.5 rounded-full bg-[#10B981] px-3 py-1 font-mono text-[10.5px] font-bold uppercase tracking-[0.06em] text-[#052E1F]">
                        <CheckCircle2 className="h-3.5 w-3.5" strokeWidth={2.5} />
                        VERIFIED RESOLVED · CLIENT FIX RECEIPT
                      </span>
                    ) : retestComparison.status === "inconclusive" ? (
                      <span className="inline-flex items-center gap-1.5 rounded-full bg-[#F59E0B] px-3 py-1 font-mono text-[10.5px] font-bold uppercase tracking-[0.06em] text-[#1C1304]">
                        RETEST INCONCLUSIVE · PARTIAL FUNNEL COVERAGE
                      </span>
                    ) : (
                      <span className="inline-flex items-center gap-1.5 rounded-full bg-[#DC2626] px-3 py-1 font-mono text-[10.5px] font-bold uppercase tracking-[0.06em] text-white">
                        {retestComparison.status === "partial_fix"
                          ? "PARTIAL FIX · ISSUE(S) STILL ACTIVE"
                          : "RETEST FAILED · ISSUE(S) STILL REPRODUCING"}
                      </span>
                    )}
                    <span
                      className={`font-mono text-[11px] ${
                        retestComparison.status === "resolved"
                          ? "text-[#A3A3A3]"
                          : "text-[#52525B]"
                      }`}
                    >
                      Time from incident to retest: {retestComparison.durationLabel}
                    </span>
                  </div>

                  <Link
                    href={`/report/${baselineScan.id}`}
                    className={`font-mono text-[11px] underline underline-offset-4 ${
                      retestComparison.status === "resolved"
                        ? "text-[#A3A3A3] hover:text-white"
                        : "text-[#52525B] hover:text-[#0A0A0A]"
                    }`}
                  >
                    View original incident ({baselineScan.id})
                  </Link>
                </div>

                <h2 className="mt-4 font-display text-[24px] font-medium tracking-[-0.025em] sm:text-[28px]">
                  {retestComparison.status === "resolved"
                    ? `All ${retestComparison.resolvedBugs.length} critical tracking issue${retestComparison.resolvedBugs.length === 1 ? "" : "s"} verified resolved on ${scan.domain}.`
                    : retestComparison.status === "inconclusive"
                      ? `Original defects were not observed, but full funnel verification did not complete.`
                      : `${retestComparison.remainingBugs.length + retestComparison.newBugs.length} critical issue${retestComparison.remainingBugs.length + retestComparison.newBugs.length === 1 ? "" : "s"} still active after retest.`}
                </h2>

                {/* Side-by-side BEFORE vs AFTER Client Proof */}
                <div className="mt-6 grid grid-cols-1 gap-4 md:grid-cols-2">
                  <div
                    className={`rounded-2xl border p-5 ${
                      retestComparison.status === "resolved"
                        ? "border-[#262626] bg-[#141414]"
                        : "border-[#E4E4E7] bg-white"
                    }`}
                  >
                    <div className="flex items-center justify-between font-mono text-[10.5px] uppercase tracking-[0.08em]">
                      <span className="font-semibold text-[#F43F5E]">
                        BEFORE · ORIGINAL INCIDENT
                      </span>
                      <span className="text-[#737373]">
                        {formatUtcTimestamp(
                          baselineScan.completed_at || baselineScan.created_at,
                          true
                        )}
                      </span>
                    </div>
                    <div className="mt-3 space-y-2">
                      {(baselineScan.bugs || [])
                        .filter((b) => b.severity !== "warning")
                        .map((b, i) => (
                          <div
                            key={`${b.code}-${i}`}
                            className={`rounded-xl border px-3.5 py-2.5 font-mono text-[11.5px] ${
                              retestComparison.status === "resolved"
                                ? "border-[#F43F5E]/30 bg-[#1B1215] text-[#FDA4AF]"
                                : "border-[#FECACA] bg-[#FEF2F2] text-[#991B1B]"
                            }`}
                          >
                            <div className="font-semibold">
                              {b.code}
                              {b.pixelId ? ` (${b.pixelId})` : ""}
                            </div>
                            <div className="mt-0.5 text-[11px] opacity-85">
                              {b.detail}
                            </div>
                          </div>
                        ))}
                    </div>
                  </div>

                  <div
                    className={`rounded-2xl border p-5 ${
                      retestComparison.status === "resolved"
                        ? "border-[#10B981]/35 bg-[#0D1F19]"
                        : "border-[#E4E4E7] bg-white"
                    }`}
                  >
                    <div className="flex items-center justify-between font-mono text-[10.5px] uppercase tracking-[0.08em]">
                      <span
                        className={`font-semibold ${
                          retestComparison.status === "resolved"
                            ? "text-[#10B981]"
                            : retestComparison.status === "inconclusive"
                              ? "text-[#B45309]"
                              : "text-[#DC2626]"
                        }`}
                      >
                        AFTER · VERIFIED RETEST
                      </span>
                      <span className="text-[#737373]">
                        {formatUtcTimestamp(
                          scan.completed_at || scan.created_at,
                          true
                        )}
                      </span>
                    </div>

                    {retestComparison.status === "resolved" ? (
                      <div className="mt-3 space-y-2 font-mono text-[12px] text-[#D1FAE5]">
                        <div className="flex items-center gap-2 font-semibold text-[#6EE7B7]">
                          <Check className="h-4 w-4" strokeWidth={2.5} />
                          <span>VERIFIED PASS · 4/4 Funnel Stages Confirmed</span>
                        </div>
                        <p className="font-sans text-[13px] leading-relaxed text-[#A7F3D0]">
                          Homepage, cookie consent, live product page, and real
                          Add-to-Cart mutation all passed with 0 critical GA4 or
                          Meta Pixel defects. Share this link or PDF directly
                          with your client as proof of resolution.
                        </p>
                      </div>
                    ) : (
                      <div className="mt-3 space-y-2 text-[12.5px] text-[#52525B]">
                        {retestComparison.resolvedBugs.length > 0 && (
                          <div className="rounded-xl border border-[#A7F3D0] bg-[#ECFDF5] px-3.5 py-2 font-mono text-[11.5px] text-[#065F46]">
                            Resolved:{" "}
                            {retestComparison.resolvedBugs
                              .map((b) => b.code)
                              .join(", ")}
                          </div>
                        )}
                        {retestComparison.remainingBugs.length > 0 && (
                          <div className="rounded-xl border border-[#FECACA] bg-[#FEF2F2] px-3.5 py-2 font-mono text-[11.5px] text-[#991B1B]">
                            Still active:{" "}
                            {retestComparison.remainingBugs
                              .map((b) => `${b.code}${b.pixelId ? ` (${b.pixelId})` : ""}`)
                              .join(", ")}
                          </div>
                        )}
                        {retestComparison.unverifiedBugs &&
                          retestComparison.unverifiedBugs.length > 0 && (
                            <div className="rounded-xl border border-[#FDE68A] bg-[#FFFBEB] px-3.5 py-2 font-mono text-[11.5px] text-[#92400E]">
                              Open (stage not re-exercised):{" "}
                              {retestComparison.unverifiedBugs
                                .map(
                                  (b) =>
                                    `${b.code}${b.pixelId ? ` (${b.pixelId})` : ""} [${formatStageLabel(b.stage)}]`
                                )
                                .join(", ")}
                            </div>
                          )}
                        {retestComparison.status === "inconclusive" && (
                          <p className="text-[13px] text-[#92400E]">
                            The retest did not reach the exact stage where the prior defect occurred (for example, checkout or cart was skipped). PixelWarden keeps that finding open until the same stage succeeds on retest.
                          </p>
                        )}
                      </div>
                    )}
                  </div>
                </div>
              </div>
            )}

            {/* HONEST ADAPTIVE COVERAGE CHECKLIST — ECOMMERCE FUNNEL OR GENERAL WEBSITE */}
            {(() => {
              const isWebsite = coverage.siteType === "website";
              const stages = isWebsite
                ? [
                    {
                      label: "Homepage loaded",
                      ok: coverage.homepageLoaded,
                      sub: coverage.botBlocked
                        ? scan.summary?.botBlockReason || "WAF / Bot challenge"
                        : "Public HTTPS DOM rendered",
                    },
                    {
                      label: "Tracking tags observed",
                      ok: coverage.pixelsDetected,
                      sub: coverage.pixelsDetected
                        ? `${coverage.totalTagHitCount} hits captured`
                        : "0 ad/analytics hits",
                    },
                    {
                      label: "Secondary page tested",
                      ok: coverage.secondaryPageVerified,
                      sub: coverage.secondaryPageVerified
                        ? scan.summary?.secondaryPageUrl?.replace(/^https?:\/\/[^/]+/, "") ||
                          "Internal page loaded"
                        : "No internal page verified",
                    },
                    {
                      label: "Consent & GTM checked",
                      ok: coverage.homepageLoaded,
                      sub: scan.summary?.consentAccepted || "No blocking CMP banner",
                    },
                  ]
                : [
                    {
                      label: "Homepage loaded",
                      ok: coverage.homepageLoaded,
                      sub: coverage.botBlocked
                        ? scan.summary?.botBlockReason || "WAF / Bot challenge"
                        : "Public HTTPS DOM rendered",
                    },
                    {
                      label: "Pixels observed",
                      ok: coverage.pixelsDetected,
                      sub: coverage.pixelsDetected
                        ? `${coverage.totalTagHitCount} hits captured`
                        : "0 ad/analytics hits",
                    },
                    {
                      label: "Product page tested",
                      ok: coverage.productPageVerified,
                      sub: coverage.productPageVerified
                        ? "Live SKU page loaded"
                        : "No product URL detected",
                    },
                    {
                      label: "Cart mutation confirmed",
                      ok: coverage.cartMutationVerified,
                      sub: coverage.cartMutationVerified
                        ? scan.summary?.atcMethod || "HTTP 200 confirmed"
                        : "Add-to-Cart not confirmed",
                    },
                    ...(typeof scan.summary?.checkoutConfirmed === "boolean"
                      ? [
                          {
                            label: "Checkout initiated",
                            ok: Boolean(coverage.checkoutInitiated),
                            sub: coverage.checkoutInitiated
                              ? scan.summary.checkoutMethod || "Verified checkout view"
                              : scan.summary.checkoutConfirmed
                                ? "Reached (checkout signal unconfirmed)"
                                : scan.summary.checkoutState === "blocked" ||
                                    scan.summary.checkoutGate === "otp_login_required"
                                  ? "Blocked by Login / OTP gate (verify in Extension)"
                                  : scan.summary.checkoutState === "timed_out"
                                    ? scan.summary.checkoutMethod || "Checkout timed out loading"
                                    : scan.summary.checkoutState === "failed" ||
                                        (typeof scan.summary.checkoutHttpStatus === "number" &&
                                          scan.summary.checkoutHttpStatus >= 400)
                                      ? scan.summary.checkoutMethod || "Checkout failed / unavailable"
                                      : scan.summary.checkoutState === "attempted_not_reached" ||
                                          scan.summary.checkoutAttempted
                                        ? scan.summary.checkoutMethod || "Attempted (view did not open)"
                                        : "Not tested automatically",
                          },
                        ]
                      : []),
                  ];
              const verifiedStageCount = stages.filter((s) => s.ok).length;

              return (
                <div className="mb-6 rounded-[26px] border border-[#E4E4E7] bg-[#F5F5F4] p-5 sm:p-6">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="text-[13px] font-semibold text-[#0A0A0A]">
                        {isWebsite
                          ? "Website Multi-Page Tag Coverage"
                          : "Funnel Test Coverage"}
                      </span>
                      {scan.summary?.detectedPlatform && (
                        <span className="rounded-full border border-[#D4D4D8] bg-white px-2.5 py-0.5 font-mono text-[10px] uppercase tracking-[0.06em] text-[#52525B]">
                          {scan.summary.detectedPlatform}
                        </span>
                      )}
                    </div>
                    <span className="font-mono text-[11.5px] text-[#52525B]">
                      {verifiedStageCount}/{stages.length} stages verified
                    </span>
                  </div>
                  <div
                    className={`mt-4 grid grid-cols-1 gap-3 sm:grid-cols-2 ${
                      stages.length >= 5 ? "lg:grid-cols-5" : "lg:grid-cols-4"
                    }`}
                  >
                    {stages.map((stage) => (
                      <div
                        key={stage.label}
                        className="flex items-start gap-3 rounded-2xl border border-[#E4E4E7] bg-white px-4 py-3.5"
                      >
                        <span
                          className={`mt-0.5 inline-flex h-5 w-5 shrink-0 items-center justify-center rounded-full ${
                            stage.ok
                              ? "bg-[#ECFDF5] text-[#059669]"
                              : "bg-[#FEF3C7] text-[#B45309]"
                          }`}
                        >
                          {stage.ok ? (
                            <Check className="h-3 w-3" strokeWidth={2.5} />
                          ) : (
                            <X className="h-3 w-3" strokeWidth={2.5} />
                          )}
                        </span>
                        <div className="min-w-0">
                          <div className="text-[13px] font-medium text-[#0A0A0A]">
                            {stage.label}
                          </div>
                          <div className="truncate font-mono text-[11px] text-[#737373]">
                            {stage.sub}
                          </div>
                        </div>
                      </div>
                    ))}
                  </div>
                </div>
              );
            })()}

            {/* Summary Telemetry Strip */}
            {scan.summary && (
              <div className="grid grid-cols-2 gap-4 md:grid-cols-4">
                <div className="rounded-[24px] border border-[#E4E4E7] bg-white p-6">
                  <div className="font-mono text-[10px] uppercase tracking-[0.1em] text-[#737373]">
                    GA4 Tags Detected
                  </div>
                  <div className="mt-2 font-mono text-[15px] font-medium text-[#0A0A0A]">
                    {scan.summary.ga4Ids.length > 0
                      ? scan.summary.ga4Ids.join(", ")
                      : "None detected"}
                  </div>
                  <div className="mt-1 text-[12px] text-[#737373]">
                    {scan.summary.ga4HitCount} network hits captured
                  </div>
                </div>

                <div className="rounded-[24px] border border-[#E4E4E7] bg-white p-6">
                  <div className="font-mono text-[10px] uppercase tracking-[0.1em] text-[#737373]">
                    Meta Pixels Detected
                  </div>
                  <div className="mt-2 break-all font-mono text-[14px] font-medium text-[#0A0A0A]">
                    {scan.summary.metaIds.length > 0
                      ? scan.summary.metaIds.slice(0, 2).join(", ")
                      : "None detected"}
                  </div>
                  <div className="mt-1 text-[12px] text-[#737373]">
                    {scan.summary.metaHitCount} pixel hits accepted
                    {typeof scan.summary.metaConversionEventCount === "number" &&
                    scan.summary.metaConversionEventCount > 0
                      ? ` · ${scan.summary.metaEventIdCount || 0}/${scan.summary.metaConversionEventCount} browser event_id present`
                      : ""}
                  </div>
                </div>

                <div className="rounded-[24px] border border-[#E4E4E7] bg-white p-6">
                  <div className="font-mono text-[10px] uppercase tracking-[0.1em] text-[#737373]">
                    {coverage.siteType === "website"
                      ? "Multi-Page Audit"
                      : "Cart Mutation"}
                  </div>
                  <div className="mt-2 font-mono text-[15px] font-medium text-[#0A0A0A]">
                    {coverage.siteType === "website"
                      ? coverage.secondaryPageVerified
                        ? "2 PAGES VERIFIED"
                        : "HOMEPAGE ONLY"
                      : scan.summary.atcConfirmed
                        ? "VERIFIED"
                        : "NOT CONFIRMED"}
                  </div>
                  <div className="mt-1 truncate text-[12px] text-[#737373]">
                    {coverage.siteType === "website"
                      ? scan.summary.secondaryPageUrl?.replace(/^https?:\/\/[^/]+/, "") ||
                        "No internal page loaded"
                      : scan.summary.atcMethod || "No cart trigger observed"}
                  </div>
                </div>

                <div className="rounded-[24px] border border-[#E4E4E7] bg-white p-6">
                  <div className="font-mono text-[10px] uppercase tracking-[0.1em] text-[#737373]">
                    Cookie Consent Banner
                  </div>
                  <div className="mt-2 truncate font-mono text-[14px] font-medium text-[#0A0A0A]">
                    {scan.summary.consentAccepted || "No blocking CMP"}
                  </div>
                  <div className="mt-1 text-[12px] text-[#737373]">
                    Post-consent telemetry evaluated
                  </div>
                </div>
              </div>
            )}

            {/* Shopify Draft Theme Preview Scope Notice */}
            {scan.summary?.isPreviewUrl && (
              <div className="mt-4 rounded-[22px] border border-[#FDE68A] bg-[#FFFBEB] px-5 py-3.5 text-[13px] text-[#92400E]">
                <span className="font-semibold">Draft Theme Preview Audited:</span>{" "}
                <span className="font-mono text-[12px] break-all">
                  {scan.summary.targetUrl}
                </span>
                .{" "}
                {scan.summary.previewCoverageNote ||
                  "Shopify visitor preview links expire after 2 days and checkout testing requires an authenticated merchant preview."}
              </div>
            )}

            {/* Per-Stage, Per-Action & Per-Destination Verification Matrix */}
            {scan.summary?.eventMatrix && scan.summary.eventMatrix.length > 0 && (
              <div className="mt-8 overflow-hidden rounded-[26px] border border-[#E4E4E7] bg-white">
                <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[#E4E4E7] bg-[#F7F7F5] px-6 py-4">
                  <div>
                    <div className="font-mono text-[10px] uppercase tracking-[0.1em] text-[#737373]">
                      Granular Event Verification Matrix
                    </div>
                    <h2 className="mt-0.5 text-[16px] font-semibold text-[#0A0A0A]">
                      Expected events by stage, action &amp; destination
                    </h2>
                  </div>
                  <button
                    type="button"
                    onClick={handleCopySlackSummary}
                    className={`inline-flex cursor-pointer items-center gap-1.5 rounded-full border px-3.5 py-1.5 text-[12px] font-medium transition-colors print:hidden ${
                      copiedSlack
                        ? "border-[#A7F3D0] bg-[#ECFDF5] text-[#065F46]"
                        : "border-[#D4D4D8] bg-white text-[#0A0A0A] hover:border-[#0A0A0A]"
                    }`}
                  >
                    {copiedSlack ? (
                      <>
                        <Check className="h-3.5 w-3.5" />
                        Slack summary copied
                      </>
                    ) : (
                      <>
                        <Copy className="h-3.5 w-3.5" />
                        Copy Slack release summary
                      </>
                    )}
                  </button>
                </div>
                <div className="overflow-x-auto">
                  <table className="w-full min-w-[680px] text-left text-[12.5px]">
                    <thead>
                      <tr className="border-b border-[#E4E4E7] font-mono text-[10px] uppercase tracking-[0.08em] text-[#737373]">
                        <th className="px-6 py-3 font-medium">Stage &amp; Action</th>
                        <th className="px-4 py-3 font-medium">Destination</th>
                        <th className="px-4 py-3 font-medium">Expected Event</th>
                        <th className="px-4 py-3 font-medium">Status</th>
                        <th className="px-6 py-3 font-medium">Evidence</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-[#F0F0EE]">
                      {scan.summary.eventMatrix.map((row, rIdx) => {
                        const pillCls =
                          row.status === "verified"
                            ? "border-[#A7F3D0] bg-[#ECFDF5] text-[#065F46]"
                            : row.status === "attempted"
                              ? "border-[#CBD5E1] bg-[#F8FAFC] text-[#334155]"
                              : row.status === "failed"
                                ? "border-[#FECACA] bg-[#FEF2F2] text-[#991B1B]"
                                : row.status === "missing"
                                  ? "border-[#FDE68A] bg-[#FFFBEB] text-[#92400E]"
                                  : "border-[#E4E4E7] bg-[#F4F4F5] text-[#52525B]";
                        const label =
                          row.status === "verified"
                            ? `COLLECTOR ${row.httpStatus || "2XX"}`
                            : row.status === "attempted"
                              ? "ATTEMPTED"
                              : row.status === "failed"
                                ? `FAILED${row.httpStatus ? ` (${row.httpStatus})` : ""}`
                                : row.status === "missing"
                                  ? "NOT OBSERVED"
                                  : "NOT TESTED";
                        return (
                          <tr key={`${row.stage}-${row.pixelId}-${row.expectedEvent}-${rIdx}`}>
                            <td className="px-6 py-3">
                              <div className="font-medium text-[#0A0A0A]">
                                {formatStageLabel(row.stage)}
                              </div>
                              <div className="truncate font-mono text-[11px] text-[#737373]">
                                {row.action}
                              </div>
                            </td>
                            <td className="px-4 py-3 font-mono text-[12px] text-[#0A0A0A]">
                              <div>{row.destination}</div>
                              {row.pixelId && (
                                <div className="text-[11px] text-[#737373]">{row.pixelId}</div>
                              )}
                            </td>
                            <td className="px-4 py-3 font-mono text-[12px] text-[#0A0A0A]">
                              {row.expectedEvent}
                            </td>
                            <td className="px-4 py-3">
                              <span
                                className={`inline-flex rounded-full border px-2.5 py-0.5 font-mono text-[10px] font-semibold uppercase ${pillCls}`}
                              >
                                {label}
                              </span>
                            </td>
                            <td className="px-6 py-3 font-mono text-[11.5px] text-[#52525B]">
                              {row.evidence}
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              </div>
            )}

            {/* Additional Observed Ad & Retention Platforms (Evidence-Only) */}
            {scan.summary &&
              (() => {
                const extras = [
                  { label: "Google Ads", ids: scan.summary.googleAdsIds || [], count: scan.summary.googleAdsHitCount || 0 },
                  { label: "TikTok", ids: scan.summary.tiktokIds || [], count: scan.summary.tiktokHitCount || 0 },
                  { label: "LinkedIn", ids: scan.summary.linkedinIds || [], count: scan.summary.linkedinHitCount || 0 },
                  { label: "Pinterest", ids: scan.summary.pinterestIds || [], count: scan.summary.pinterestHitCount || 0 },
                  { label: "Snapchat", ids: scan.summary.snapchatIds || [], count: scan.summary.snapchatHitCount || 0 },
                  { label: "Klaviyo", ids: scan.summary.klaviyoIds || [], count: scan.summary.klaviyoHitCount || 0 },
                ].filter((p) => p.count > 0 || p.ids.length > 0);
                if (extras.length === 0) return null;
                return (
                  <div className="mt-4 flex flex-wrap items-center justify-between gap-3 rounded-[22px] border border-[#E4E4E7] bg-white px-5 py-3.5">
                    <span className="font-mono text-[10.5px] uppercase tracking-[0.1em] text-[#737373]">
                      Additional Ad &amp; Retention Tags Observed
                    </span>
                    <div className="flex flex-wrap items-center gap-2">
                      {extras.map((p) => (
                        <span
                          key={p.label}
                          className="rounded-full border border-[#E4E4E7] bg-[#F5F5F4] px-3 py-1 font-mono text-[11.5px] text-[#0A0A0A]"
                        >
                          {p.label}: {p.ids.slice(0, 2).join(", ") || "Active"} ({p.count})
                        </span>
                      ))}
                    </div>
                  </div>
                );
              })()}

            {/* Diagnostic Findings Section (Honest Verdict + Grouped Criticals + Advisories) */}
            <div className="mt-12">
              <p className="text-[13px] font-medium text-[#737373]">
                Diagnostic findings
              </p>
              <h2 className="mt-1 font-display text-[28px] font-medium tracking-[-0.025em] text-[#0A0A0A]">
                {criticalBugs.length > 0
                  ? `${criticalBugs.length} critical ${criticalBugs.length === 1 ? "issue" : "issues"} requiring action`
                  : coverage.verdict === "pass"
                    ? coverage.siteType === "website"
                      ? "0 critical issues detected across multi-page audit"
                      : "0 critical issues detected across verified funnel"
                    : coverage.botBlocked
                      ? "External scan blocked by bot/WAF protection"
                      : coverage.siteType === "website"
                        ? "Website audit completed with partial signal coverage"
                        : "Audit completed with incomplete funnel coverage"}
              </h2>

              {/* Honest Verdict Banner when 0 critical bugs */}
              {criticalBugs.length === 0 && coverage.verdict === "pass" && (
                <div className="mt-5 rounded-[24px] border border-[#A7F3D0] bg-[#ECFDF5] p-6">
                  <div className="font-mono text-[11px] font-semibold uppercase tracking-[0.1em] text-[#065F46]">
                    {coverage.siteType === "website"
                      ? "0 CRITICAL ISSUES · VERIFIED BROWSER SCOPE"
                      : "0 CRITICAL ISSUES · VERIFIED FUNNEL SCOPE"}
                  </div>
                  <p className="mt-2 text-[14.5px] leading-relaxed text-[#064E3B]">
                    {coverage.explanation}
                  </p>
                </div>
              )}

              {criticalBugs.length === 0 &&
                (coverage.verdict === "partial" ||
                  coverage.verdict === "unverified") && (
                  <div className="mt-5 rounded-[24px] border border-[#FDE68A] bg-[#FFFBEB] p-6">
                    <div className="flex items-center gap-2 font-mono text-[11px] font-semibold uppercase tracking-[0.1em] text-[#92400E]">
                      <AlertTriangle className="h-4 w-4" strokeWidth={2} />
                      <span>{coverage.headline}</span>
                    </div>
                    <p className="mt-2.5 text-[14.5px] leading-relaxed text-[#78350F]">
                      {coverage.explanation}
                    </p>
                    {coverage.missingSteps.length > 0 && (
                      <ul className="mt-3 list-disc space-y-1 pl-5 text-[13px] text-[#92400E]">
                        {coverage.missingSteps.map((m) => (
                          <li key={m}>{m}</li>
                        ))}
                      </ul>
                    )}
                  </div>
                )}

              {/* Grouped Critical Bugs */}
              {criticalBugs.length > 0 && (
                <div className="mt-5 space-y-5">
                  {criticalBugs.map((bug, idx) => {
                    const bugKey = `crit-${bug.code}-${bug.pixelId || idx}`;
                    const presentation = getBugPresentation(bug);
                    const isTicketCopied = copiedBugKey === bugKey;

                    return (
                      <div
                        key={bugKey}
                        className="overflow-hidden rounded-[26px] border border-[#E4E4E7] bg-white"
                      >
                        <div className="flex flex-col justify-between gap-4 border-b border-[#E4E4E7] bg-[#F7F7F5] px-6 py-5 sm:flex-row sm:items-start">
                          <div className="min-w-0 flex-1">
                            <div className="flex flex-wrap items-center gap-2">
                              <span className="inline-flex rounded-full border border-[#FECACA] bg-[#FEF2F2] px-2.5 py-0.5 font-mono text-[10px] font-semibold uppercase tracking-[0.04em] text-[#991B1B]">
                                CRITICAL
                              </span>
                              <span
                                className={`inline-flex rounded-full border px-2.5 py-0.5 text-[11px] font-medium ${getRiskPillClasses(
                                  presentation.riskCategory
                                )}`}
                              >
                                {presentation.riskCategory}
                              </span>
                              <span className="inline-flex rounded-full border border-[#E4E4E7] bg-white px-2.5 py-0.5 text-[11px] font-medium text-[#52525B]">
                                {formatStageLabel(bug.stage)}
                              </span>
                              {(bug.occurrences || 1) > 1 && (
                                <span className="rounded-full bg-[#0A0A0A] px-2.5 py-0.5 font-mono text-[10.5px] text-white">
                                  Observed {bug.occurrences}x
                                </span>
                              )}
                            </div>

                            <h3 className="mt-2.5 text-[18px] font-semibold leading-snug tracking-[-0.015em] text-[#0A0A0A]">
                              {presentation.title}
                            </h3>

                            <div className="mt-2 flex flex-wrap items-center gap-2">
                              <span className="rounded-md border border-[#E4E4E7] bg-white px-2 py-0.5 font-mono text-[11px] text-[#737373]">
                                {bug.code}
                              </span>
                              {bug.pixelId && (
                                <span className="rounded-md border border-[#E4E4E7] bg-white px-2 py-0.5 font-mono text-[11px] text-[#52525B]">
                                  ID: {bug.pixelId}
                                </span>
                              )}
                            </div>
                          </div>

                          <button
                            type="button"
                            onClick={() => handleCopyDevTicket(bug, bugKey)}
                            className={`inline-flex shrink-0 items-center gap-1.5 self-start rounded-full border px-3.5 py-1.5 text-[12px] font-medium transition-colors print:hidden ${
                              isTicketCopied
                                ? "border-[#A7F3D0] bg-[#ECFDF5] text-[#065F46]"
                                : "border-[#D4D4D8] bg-white text-[#0A0A0A] hover:border-[#0A0A0A]"
                            }`}
                          >
                            {isTicketCopied ? (
                              <>
                                <Check className="h-3.5 w-3.5" />
                                Copied ticket
                              </>
                            ) : (
                              <>
                                <Copy className="h-3.5 w-3.5" />
                                Copy Dev Ticket
                              </>
                            )}
                          </button>
                        </div>

                        <div className="p-6">
                          {/* Expected vs. Actually Captured Evidence Diff */}
                          <div className="grid gap-3 md:grid-cols-2">
                            <div className="rounded-2xl border border-[#D1FAE5] bg-[#F0FDF4]/60 px-4 py-3.5">
                              <div className="font-mono text-[10px] font-semibold uppercase tracking-[0.08em] text-[#065F46]">
                                Expected behavior
                              </div>
                              <p className="mt-1.5 text-[13px] leading-relaxed text-[#14532D]">
                                {presentation.expectedBehavior}
                              </p>
                            </div>
                            <div className="rounded-2xl border border-[#FECACA] bg-[#FEF2F2]/70 px-4 py-3.5">
                              <div className="font-mono text-[10px] font-semibold uppercase tracking-[0.08em] text-[#991B1B]">
                                Actually captured
                              </div>
                              <p className="mt-1.5 font-mono text-[12.5px] leading-relaxed text-[#7F1D1D]">
                                {presentation.observedBehavior}
                              </p>
                              {bug.url && (
                                <p
                                  className="mt-2 truncate font-mono text-[11px] text-[#991B1B]/80"
                                  title={bug.url}
                                >
                                  URL: {bug.url}
                                </p>
                              )}
                            </div>
                          </div>

                          {presentation.impact && (
                            <div className="mt-5 rounded-2xl border border-[#E4E4E7] bg-[#F7F7F5] px-5 py-4">
                              <div className="text-[11.5px] font-semibold text-[#52525B]">
                                Why this impacts reporting &amp; ad spend
                              </div>
                              <p className="mt-1.5 text-[14px] leading-relaxed text-[#52525B]">
                                {presentation.impact}
                              </p>
                            </div>
                          )}

                          {presentation.fixSteps.length > 0 && (
                            <div className="mt-6">
                              <div className="flex flex-wrap items-center justify-between gap-2">
                                <div className="text-[12px] font-semibold text-[#0A0A0A]">
                                  Recommended fix steps (share with your developer)
                                </div>
                                {presentation.playbookSlug && (
                                  <Link
                                    href={`/docs/${presentation.playbookSlug}`}
                                    className="inline-flex items-center gap-1 text-[12px] font-medium text-[#0A0A0A] underline decoration-[#D4D4D8] underline-offset-4 hover:decoration-[#0A0A0A] print:hidden"
                                  >
                                    Open code fix guide
                                    <ArrowRight className="h-3.5 w-3.5" />
                                  </Link>
                                )}
                              </div>
                              <ol className="mt-2.5 list-decimal space-y-2 pl-5 text-[14px] leading-relaxed text-[#52525B]">
                                {presentation.fixSteps.map((step, sIdx) => (
                                  <li key={sIdx}>{step}</li>
                                ))}
                              </ol>
                            </div>
                          )}
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}

              {/* Separate Collapsible Warnings & Advisories (Never Inflates Critical Count) */}
              {advisoryBugs.length > 0 && (
                <details className="mt-6 rounded-[24px] border border-[#E4E4E7] bg-[#FAFAFA] p-6">
                  <summary className="flex cursor-pointer list-none items-center justify-between gap-3 text-[15px] font-medium text-[#0A0A0A] [&::-webkit-details-marker]:hidden">
                    <span>
                      Secondary warnings &amp; optimization advisories (
                      {advisoryBugs.length})
                    </span>
                    <span className="font-mono text-[11px] text-[#737373]">
                      Toggle details
                    </span>
                  </summary>
                  <div className="mt-4 space-y-3 border-t border-[#E4E4E7] pt-4">
                    {advisoryBugs.map((warn, idx) => {
                      const warnKey = `adv-${warn.code}-${warn.pixelId || idx}`;
                      const presentation = getBugPresentation(warn);
                      const isTicketCopied = copiedBugKey === warnKey;

                      return (
                        <div
                          key={warnKey}
                          className="rounded-2xl border border-[#E4E4E7] bg-white p-4"
                        >
                          <div className="flex flex-wrap items-start justify-between gap-3">
                            <div className="min-w-0 flex-1">
                              <div className="flex flex-wrap items-center gap-2">
                                <span className="rounded-full border border-[#FDE68A] bg-[#FFFBEB] px-2.5 py-0.5 font-mono text-[10px] font-medium uppercase text-[#92400E]">
                                  ADVISORY
                                </span>
                                <span className="text-[11px] font-medium text-[#52525B]">
                                  {formatStageLabel(warn.stage)}
                                  {(warn.occurrences || 1) > 1
                                    ? ` · ${warn.occurrences}x`
                                    : ""}
                                </span>
                                {warn.pixelId && (
                                  <span className="font-mono text-[11px] text-[#737373]">
                                    ID: {warn.pixelId}
                                  </span>
                                )}
                              </div>
                              <div className="mt-1.5 text-[14px] font-semibold text-[#0A0A0A]">
                                {presentation.title}
                              </div>
                              <div className="mt-0.5 font-mono text-[11px] text-[#737373]">
                                {warn.code}
                              </div>
                            </div>

                            <button
                              type="button"
                              onClick={() => handleCopyDevTicket(warn, warnKey)}
                              className={`inline-flex shrink-0 items-center gap-1 rounded-full border px-3 py-1 text-[11px] font-medium transition-colors print:hidden ${
                                isTicketCopied
                                  ? "border-[#A7F3D0] bg-[#ECFDF5] text-[#065F46]"
                                  : "border-[#E4E4E7] bg-[#FAFAFA] text-[#52525B] hover:border-[#0A0A0A] hover:text-[#0A0A0A]"
                              }`}
                            >
                              {isTicketCopied ? (
                                <>
                                  <Check className="h-3 w-3" />
                                  Copied
                                </>
                              ) : (
                                <>
                                  <Copy className="h-3 w-3" />
                                  Copy ticket
                                </>
                              )}
                            </button>
                          </div>

                          <p className="mt-2.5 font-mono text-[12px] leading-relaxed text-[#52525B]">
                            {warn.detail}
                          </p>
                          <p className="mt-1.5 text-[12.5px] text-[#737373]">
                            <span className="font-medium text-[#52525B]">
                              Expected:
                            </span>{" "}
                            {presentation.expectedBehavior}
                          </p>
                        </div>
                      );
                    })}
                  </div>
                </details>
              )}
            </div>

            {scan.summary &&
              (scan.summary.ga4SampleHits.length > 0 ||
                scan.summary.metaSampleHits.length > 0 ||
                (scan.summary.extraSampleHits?.length || 0) > 0) && (
                <div className="mt-12">
                  <p className="text-[13px] font-medium text-[#737373]">
                    Network trace capture
                  </p>
                  <h2 className="mt-1 font-display text-[28px] font-medium tracking-[-0.025em] text-[#0A0A0A]">
                    Captured Network Evidence
                  </h2>
                  <div className="mt-4 rounded-[26px] border border-[#222222] bg-[#0A0A0A] p-6 font-mono text-[12px] leading-6 text-[#D4D4D4]">
                    <div className="mb-3 border-b border-[#222222] pb-2 text-[10px] uppercase tracking-[0.1em] text-[#737373]">
                      Raw Outbound Browser Telemetry · {scan.domain}
                    </div>
                    <div className="space-y-1.5 overflow-x-auto">
                      {scan.summary.ga4SampleHits.map((hit, i) => (
                        <div key={`ga-${i}`} className="whitespace-pre">
                          <span className="text-[#6EE7B7]">[GA4]  </span>
                          <span className="text-[#E5E5E5]">{hit}</span>
                        </div>
                      ))}
                      {scan.summary.metaSampleHits.map((hit, i) => (
                        <div key={`meta-${i}`} className="whitespace-pre">
                          <span className="font-medium text-white">[META] </span>
                          <span className="text-[#E5E5E5]">{hit}</span>
                        </div>
                      ))}
                      {(scan.summary.extraSampleHits || []).map((hit, i) => (
                        <div key={`ex-${i}`} className="whitespace-pre">
                          <span className="text-[#A7F3D0]">[TAG]  </span>
                          <span className="text-[#E5E5E5]">{hit}</span>
                        </div>
                      ))}
                    </div>
                  </div>
                </div>
              )}

            {scan.proof_png_url ? (
              <div className="mt-12">
                <div className="flex flex-wrap items-end justify-between gap-4">
                  <div>
                    <p className="text-[13px] font-medium text-[#737373]">
                      Client deliverable
                    </p>
                    <h2 className="mt-1 font-display text-[28px] font-medium tracking-[-0.025em] text-[#0A0A0A]">
                      Shareable Proof Card
                    </h2>
                  </div>
                  <a
                    href={proofDownloadUrl}
                    className="rounded-full border border-[#D4D4D8] px-4 py-1.5 font-mono text-[11px] uppercase tracking-[0.06em] text-[#0A0A0A] hover:border-[#0A0A0A]"
                  >
                    Download high-res PNG
                  </a>
                </div>
                <div className="mt-4 overflow-hidden rounded-[26px] border border-[#222222] bg-[#0A0A0A] p-3">
                  {/* eslint-disable-next-line @next/next/no-img-element */}
                  <img
                    src={proofImageUrl}
                    alt={`PixelWarden proof card for ${scan.domain}`}
                    className="w-full rounded-2xl"
                  />
                </div>
              </div>
            ) : scan.status === "completed" && scan.summary?.proofStatus === "failed" ? (
              <div className="mt-12 rounded-[26px] border border-[#FCD34D] bg-[#FFFBEB] p-6">
                <div className="flex flex-wrap items-start justify-between gap-4">
                  <div>
                    <p className="font-mono text-[11px] uppercase tracking-[0.08em] text-[#92400E]">
                      PROOF PNG STATUS · ATTACHMENT FAILED
                    </p>
                    <h2 className="mt-1 font-display text-[22px] font-medium tracking-[-0.02em] text-[#0A0A0A]">
                      Proof Card PNG could not be attached to this report.
                    </h2>
                    <p className="mt-1.5 text-[13.5px] text-[#78350F]">
                      The diagnostic findings and event verification table above are complete and saved,
                      but the shareable PNG attachment failed
                      {scan.summary.proofError ? ` (${scan.summary.proofError})` : ""}.
                    </p>
                  </div>
                  <div className="flex flex-wrap items-center gap-2.5">
                    {canRetest && (
                      <button
                        type="button"
                        onClick={handleRetest}
                        disabled={retesting}
                        className="inline-flex h-10 cursor-pointer items-center gap-2 rounded-full bg-[#0A0A0A] px-4 text-[13px] font-medium text-white transition-colors hover:bg-[#262626] disabled:opacity-60"
                      >
                        <RefreshCw
                          className={`h-3.5 w-3.5 ${retesting ? "animate-spin" : ""}`}
                          strokeWidth={1.75}
                        />
                        <span>{retesting ? "Retrying…" : "Retry Proof (Re-run)"}</span>
                      </button>
                    )}
                    <button
                      type="button"
                      onClick={() => window.print()}
                      className="inline-flex h-10 cursor-pointer items-center gap-2 rounded-full border border-[#D4D4D8] bg-white px-4 text-[13px] font-medium text-[#0A0A0A] transition-colors hover:border-[#0A0A0A]"
                    >
                      <Printer className="h-3.5 w-3.5" strokeWidth={1.75} />
                      <span>Print / PDF</span>
                    </button>
                  </div>
                </div>
              </div>
            ) : scan.status === "completed" && !scan.id.startsWith("sample-") ? (
              <div className="mt-12 rounded-[26px] border border-[#E4E4E7] bg-[#FAFAFA] px-6 py-4 text-[13px] text-[#52525B]">
                <span className="font-mono text-[11px] uppercase tracking-[0.08em] text-[#737373]">
                  PROOF CARD PNG · GENERATING
                </span>{" "}
                — Finalizing your downloadable Proof Card PNG from the saved findings…
              </div>
            ) : null}

            {/* Contextual Release QA Next Action Bar (Tailored to Verdict) */}
            <div className="mt-14 flex flex-col items-start justify-between gap-6 rounded-[28px] bg-[#0A0A0A] p-8 text-white sm:flex-row sm:items-center print:hidden">
              <div className="max-w-[640px]">
                <p className="text-[12.5px] font-medium text-[#10B981]">
                  {coverage.verdict === "fail"
                    ? "Action required · Hand to developer & prove the fix"
                    : coverage.verdict === "pass"
                      ? "Release QA ready · Save repeatable check"
                      : "Finish coverage in your own browser session"}
                </p>
                <h3 className="mt-2 font-display text-[24px] font-medium leading-snug tracking-[-0.02em] text-white">
                  {coverage.verdict === "fail"
                    ? `Send these traces for ${scan.domain} to your developer, then click Retest.`
                    : coverage.verdict === "pass"
                      ? `Save this check for ${scan.domain} so you can rerun it on every theme or app release.`
                      : `Complete Cart & Checkout verification for ${scan.domain} with the free Chrome Extension.`}
                </h3>
                <p className="mt-2 text-[14px] text-[#A3A3A3]">
                  {coverage.verdict === "fail"
                    ? "Copy the Slack release summary or individual developer tickets above. After deploying the fix, rerun the audit to generate a stage-verified Before/After fix receipt."
                    : coverage.verdict === "pass"
                      ? "Lock your expected GA4 & Meta IDs plus an in-stock product URL so every future theme publish or scheduled sweep catches drift immediately."
                      : "When cloud crawlers hit custom drawers, login gates, or bot challenges, the PixelWarden Chrome Extension Side Panel verifies your real clicks directly in Chrome with zero data leaving your browser."}
                </p>
              </div>
              <div className="flex flex-wrap items-center gap-2.5">
                <button
                  type="button"
                  onClick={handleCopySlackSummary}
                  className="inline-flex h-11 shrink-0 cursor-pointer items-center gap-2 rounded-full border border-[#333333] bg-[#141414] px-5 text-[13px] font-medium text-white transition-colors hover:border-white"
                >
                  {copiedSlack ? (
                    <>
                      <Check className="h-4 w-4 text-[#10B981]" />
                      <span>Slack summary copied</span>
                    </>
                  ) : (
                    <>
                      <Copy className="h-4 w-4" />
                      <span>Copy Slack summary</span>
                    </>
                  )}
                </button>
                {coverage.verdict === "partial" || coverage.verdict === "unverified" ? (
                  <a
                    href={CHROME_WEB_STORE_URL}
                    target="_blank"
                    rel="noreferrer"
                    className="inline-flex h-11 shrink-0 items-center gap-2 rounded-full border border-white bg-white px-6 text-[13px] font-semibold text-[#0A0A0A] transition-colors hover:bg-[#E5E5E5]"
                  >
                    <span>Guided Chrome check</span>
                    <ArrowRight className="h-4 w-4" strokeWidth={1.75} />
                  </a>
                ) : coverage.verdict === "fail" ? (
                  <button
                    type="button"
                    onClick={handleRetest}
                    disabled={retesting}
                    className="inline-flex h-11 shrink-0 cursor-pointer items-center gap-2 rounded-full border border-white bg-white px-6 text-[13px] font-semibold text-[#0A0A0A] transition-colors hover:bg-[#E5E5E5] disabled:opacity-60"
                  >
                    <RefreshCw className={`h-4 w-4 ${retesting ? "animate-spin" : ""}`} />
                    <span>{retesting ? "Launching retest..." : "Retest & Verify Fix"}</span>
                  </button>
                ) : (
                  <Link
                    href={
                      user
                        ? `/dashboard?addDomain=${encodeURIComponent(scan.domain)}`
                        : `/signup?scan=${encodeURIComponent(scan.id)}&domain=${encodeURIComponent(scan.domain)}`
                    }
                    className="inline-flex h-11 shrink-0 items-center gap-2 rounded-full border border-white bg-white px-6 text-[13px] font-semibold text-[#0A0A0A] transition-colors hover:bg-[#E5E5E5]"
                  >
                    <span>Save for next release</span>
                    <ArrowRight className="h-4 w-4" strokeWidth={1.75} />
                  </Link>
                )}
              </div>
            </div>
          </>
        )}
      </div>
    </div>
  );
}
