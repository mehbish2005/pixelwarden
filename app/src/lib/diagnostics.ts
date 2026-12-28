import { enrichBugWithPlaybook } from "./bug-playbook";
import type {
  DiagnosticVerdict,
  ScanRecord,
  ScanSummary,
  StoreHealthStatus,
  TelemetryBug,
} from "./types";

/**
 * Only genuinely ROAS-breaking or conversion-corrupting defects are classified as Critical.
 * Upper-funnel catalog/metadata gaps (e.g. missing ViewContent content_ids or missing eid)
 * are classified honestly as Warnings/Advisories so reports stay surgical and noise-free.
 */
const CRITICAL_CODES = new Set<string>([
  "GTM_CONTAINER_HTTP_ERROR",
  "GA4_DUPLICATE_PAGEVIEW",
  "META_DUPLICATE_PAGEVIEW",
  "META_DUPLICATE_ADDTOCART",
  "META_DUPLICATE_INITIATECHECKOUT",
  "GA4_DUPLICATE_ADD_TO_CART",
  "GA4_DUPLICATE_BEGIN_CHECKOUT",
  "META_ADDTOCART_INVALID_REVENUE",
  "META_INITIATECHECKOUT_INVALID_REVENUE",
  "GA4_ADD_TO_CART_INVALID_REVENUE",
  "GA4_BEGIN_CHECKOUT_INVALID_REVENUE",
  "DATALAYER_VIEW_ITEM_DROPPED",
  "DATALAYER_ADD_TO_CART_DROPPED",
  "DATALAYER_BEGIN_CHECKOUT_DROPPED",
  "EXPECTED_GA4_PIXEL_MISSING",
  "EXPECTED_META_PIXEL_MISSING",
]);

export function classifyBugSeverity(code: string): "critical" | "warning" {
  return CRITICAL_CODES.has(code) ? "critical" : "warning";
}

export function extractPixelIdFromDetail(detail: string): string | undefined {
  const ga4 = detail.match(/\b(G-[A-Z0-9]{6,14})\b/);
  if (ga4) return ga4[1];
  const meta = detail.match(/Meta Pixel \(([^)]+)\)/i);
  if (meta && meta[1] && meta[1] !== "UNKNOWN") return meta[1];
  const tt = detail.match(/TikTok Pixel \(([^)]+)\)/i);
  if (tt && tt[1]) return tt[1];
  return undefined;
}

/**
 * Deduplicates and groups noisy repeated raw scanner findings by (code + pixelId)
 * across stages and duplicate firings, returning a concise, executive-ready list.
 */
export function consolidateAndEnrichBugs(
  rawBugs: TelemetryBug[],
  rawWarnings: Array<string | TelemetryBug> = []
): {
  criticalBugs: TelemetryBug[];
  advisoryBugs: TelemetryBug[];
  allBugs: TelemetryBug[];
} {
  const grouped = new Map<
    string,
    {
      bug: TelemetryBug;
      stages: Set<string>;
      count: number;
    }
  >();

  const ingest = (raw: TelemetryBug, forcedSeverity?: "critical" | "warning") => {
    const code = String(raw.code || "UNKNOWN_ISSUE");
    const detail = String(raw.detail || "");
    const pixelId = raw.pixelId || extractPixelIdFromDetail(detail);
    const severity = forcedSeverity || classifyBugSeverity(code);
    const key = `${code}::${pixelId || "global"}`;

    const existing = grouped.get(key);
    if (existing) {
      existing.count += Math.max(1, Number(raw.occurrences || 1));
      if (raw.stage) existing.stages.add(raw.stage);
      for (const s of raw.affectedStages || []) existing.stages.add(s);
      // Upgrade to critical if any merged item is critical
      if (severity === "critical") existing.bug.severity = "critical";
      return;
    }

    const enriched = enrichBugWithPlaybook({
      ...raw,
      code,
      detail,
      pixelId,
      severity,
    });
    const stages = new Set<string>();
    if (raw.stage) stages.add(raw.stage);
    for (const s of raw.affectedStages || []) stages.add(s);

    grouped.set(key, {
      bug: { ...enriched, pixelId, severity },
      stages,
      count: Math.max(1, Number(raw.occurrences || 1)),
    });
  };

  for (const b of rawBugs || []) {
    if (b && typeof b === "object" && b.code) ingest(b);
  }

  for (const w of rawWarnings || []) {
    if (w && typeof w === "object" && "code" in w && w.code) {
      ingest(w, "warning");
    }
  }

  const allBugs: TelemetryBug[] = [];
  for (const entry of grouped.values()) {
    const stageList = [...entry.stages];
    allBugs.push({
      ...entry.bug,
      occurrences: entry.count,
      affectedStages: stageList,
      stage: stageList.join(", ") || entry.bug.stage,
    });
  }

  // Sort critical first, then by occurrences descending
  allBugs.sort((a, b) => {
    const sevA = a.severity === "warning" ? 1 : 0;
    const sevB = b.severity === "warning" ? 1 : 0;
    if (sevA !== sevB) return sevA - sevB;
    return (b.occurrences || 1) - (a.occurrences || 1);
  });

  const criticalBugs = allBugs.filter((b) => b.severity !== "warning");
  const rawAdvisoryBugs = allBugs.filter((b) => b.severity === "warning");

  // Consolidate repetitive advisories across multiple legacy pixel IDs at the same code+stage
  // (e.g., 4 legacy Meta pixels firing identical ViewContent metadata warnings -> 1 clean grouped advisory)
  const advisoryGrouped = new Map<
    string,
    { bug: TelemetryBug; pixelIds: Set<string>; stages: Set<string>; count: number }
  >();
  for (const adv of rawAdvisoryBugs) {
    const key = `${adv.code}::${adv.stage}`;
    const existing = advisoryGrouped.get(key);
    if (existing) {
      existing.count += Math.max(1, adv.occurrences || 1);
      if (adv.pixelId) existing.pixelIds.add(adv.pixelId);
      for (const s of adv.affectedStages || [adv.stage]) if (s) existing.stages.add(s);
    } else {
      const pixelIds = new Set<string>();
      if (adv.pixelId) pixelIds.add(adv.pixelId);
      const stages = new Set<string>(adv.affectedStages || [adv.stage]);
      advisoryGrouped.set(key, {
        bug: adv,
        pixelIds,
        stages,
        count: Math.max(1, adv.occurrences || 1),
      });
    }
  }

  const advisoryBugs: TelemetryBug[] = [];
  for (const entry of advisoryGrouped.values()) {
    const pids = [...entry.pixelIds];
    const stageList = [...entry.stages];
    const isMultiPixel = pids.length > 1;
    advisoryBugs.push({
      ...entry.bug,
      pixelId: isMultiPixel ? `${pids.length} pixels: ${pids.slice(0, 3).join(", ")}${pids.length > 3 ? ` +${pids.length - 3}` : ""}` : pids[0] || entry.bug.pixelId,
      occurrences: entry.count,
      affectedStages: stageList,
      stage: stageList.join(", ") || entry.bug.stage,
      detail: isMultiPixel
        ? `${pids.length} pixels (${pids.join(", ")}) triggered ${entry.bug.code} on ${stageList.join(", ")}.`
        : entry.bug.detail,
    });
  }

  const mergedAll = [...criticalBugs, ...advisoryBugs];
  return { criticalBugs, advisoryBugs, allBugs: mergedAll };
}

/**
 * Store-Specific Expected Baseline Drift Evaluator:
 * Compares observed GA4 & Meta IDs against the store's configured/auto-captured baseline.
 * - Missing expected GA4/Meta ID -> CRITICAL (catches full pixel wipeouts after theme deploys!)
 * - Unexpected rogue pixel ID (when baseline is configured) -> WARNING advisory
 */
export function evaluateBaselineDrift(params: {
  domain: string;
  productUrl?: string;
  expectedGa4Ids: string[];
  expectedMetaIds: string[];
  observedGa4Ids: string[];
  observedMetaIds: string[];
}): TelemetryBug[] {
  const drift: TelemetryBug[] = [];
  const targetUrl = params.productUrl || `https://${params.domain}`;
  const obsGa4 = new Set(params.observedGa4Ids.map((id) => id.trim().toUpperCase()).filter(Boolean));
  const obsMeta = new Set(params.observedMetaIds.map((id) => id.trim()).filter(Boolean));
  const expGa4 = params.expectedGa4Ids.map((id) => id.trim().toUpperCase()).filter(Boolean);
  const expMeta = params.expectedMetaIds.map((id) => id.trim()).filter(Boolean);

  for (const expected of expGa4) {
    if (!obsGa4.has(expected)) {
      drift.push({
        code: "EXPECTED_GA4_PIXEL_MISSING",
        stage: "baseline_check",
        url: targetUrl,
        pixelId: expected,
        severity: "critical",
        detail: `Expected GA4 property (${expected}) from this store's baseline fired ZERO network requests during the browser funnel check.`,
      });
    }
  }

  for (const expected of expMeta) {
    if (!obsMeta.has(expected)) {
      drift.push({
        code: "EXPECTED_META_PIXEL_MISSING",
        stage: "baseline_check",
        url: targetUrl,
        pixelId: expected,
        severity: "critical",
        detail: `Expected Meta Pixel (${expected}) from this store's baseline fired ZERO network requests during the browser funnel check.`,
      });
    }
  }

  if (expGa4.length > 0) {
    const expGa4Set = new Set(expGa4);
    for (const observed of obsGa4) {
      if (!expGa4Set.has(observed)) {
        drift.push({
          code: "UNEXPECTED_PIXEL_DETECTED",
          stage: "baseline_check",
          url: targetUrl,
          pixelId: observed,
          severity: "warning",
          detail: `Unrecognized GA4 property (${observed}) fired on ${params.domain} outside the store's expected baseline (${expGa4.join(", ")}).`,
        });
      }
    }
  }

  if (expMeta.length > 0) {
    const expMetaSet = new Set(expMeta);
    for (const observed of obsMeta) {
      if (!expMetaSet.has(observed)) {
        drift.push({
          code: "UNEXPECTED_PIXEL_DETECTED",
          stage: "baseline_check",
          url: targetUrl,
          pixelId: observed,
          severity: "warning",
          detail: `Unrecognized Meta Pixel (${observed}) fired on ${params.domain} outside the store's expected baseline (${expMeta.join(", ")}).`,
        });
      }
    }
  }

  return drift;
}

/**
 * Deterministic fingerprint of active critical defects for smart alert deduplication
 * (prevents repeating identical emails every sweep while still firing on new/changed bugs or recovery).
 */
export function computeCriticalFingerprint(bugs: TelemetryBug[]): string {
  const keys = bugs
    .filter((b) => b.severity !== "warning")
    .map((b) => `${b.code}:${b.pixelId || "global"}`)
    .sort();
  return [...new Set(keys)].join("|");
}

export interface RetestReceiptComparison {
  status: "resolved" | "partial_fix" | "still_failing" | "inconclusive";
  resolvedBugs: TelemetryBug[];
  remainingBugs: TelemetryBug[];
  newBugs: TelemetryBug[];
  baselineCriticalCount: number;
  retestCriticalCount: number;
  durationLabel: string;
}

function bugIdentity(b: TelemetryBug): string {
  return `${b.code}::${b.pixelId || "global"}`;
}

function formatDurationBetween(startIso: string | null, endIso: string | null): string {
  if (!startIso || !endIso) return "Verified live";
  const diffMs = Math.max(0, Date.parse(endIso) - Date.parse(startIso));
  if (!Number.isFinite(diffMs)) return "Verified live";
  const mins = Math.round(diffMs / 60_000);
  if (mins < 1) return "Under 1 minute";
  if (mins < 60) return `${mins}m`;
  const hrs = Math.floor(mins / 60);
  const remMins = mins % 60;
  if (hrs < 24) return remMins > 0 ? `${hrs}h ${remMins}m` : `${hrs}h`;
  const days = Math.floor(hrs / 24);
  const remHrs = hrs % 24;
  return remHrs > 0 ? `${days}d ${remHrs}h` : `${days}d`;
}

/**
 * "Find It, Explain It, Prove The Fix" — Before/After Client Resolution Receipt Diff
 */
export function compareRetestAgainstBaseline(
  baseline: ScanRecord,
  retest: ScanRecord
): RetestReceiptComparison {
  const baseCrit = (baseline.bugs || []).filter((b) => b.severity !== "warning");
  const retestCrit = (retest.bugs || []).filter((b) => b.severity !== "warning");

  const baseMap = new Map(baseCrit.map((b) => [bugIdentity(b), b]));
  const retestMap = new Map(retestCrit.map((b) => [bugIdentity(b), b]));

  const resolvedBugs: TelemetryBug[] = [];
  const remainingBugs: TelemetryBug[] = [];
  const newBugs: TelemetryBug[] = [];

  for (const [key, bug] of baseMap.entries()) {
    if (retestMap.has(key)) remainingBugs.push(retestMap.get(key)!);
    else resolvedBugs.push(bug);
  }
  for (const [key, bug] of retestMap.entries()) {
    if (!baseMap.has(key)) newBugs.push(bug);
  }

  const retestCoverage = evaluateScanCoverage(retest);
  let status: RetestReceiptComparison["status"] = "inconclusive";

  if (
    baseCrit.length > 0 &&
    remainingBugs.length === 0 &&
    newBugs.length === 0 &&
    retestCoverage.verdict === "pass"
  ) {
    status = "resolved";
  } else if (remainingBugs.length === 0 && newBugs.length === 0) {
    // Bugs are not observed, but funnel coverage was partial/unverified — stay honest!
    status = "inconclusive";
  } else if (resolvedBugs.length > 0) {
    status = "partial_fix";
  } else {
    status = "still_failing";
  }

  return {
    status,
    resolvedBugs,
    remainingBugs,
    newBugs,
    baselineCriticalCount: baseCrit.length,
    retestCriticalCount: retestCrit.length,
    durationLabel: formatDurationBetween(
      baseline.completed_at || baseline.created_at,
      retest.completed_at || retest.created_at
    ),
  };
}

function hasSpecificProductPath(productUrl: string | undefined, domain: string): boolean {
  if (!productUrl) return false;
  try {
    const u = new URL(productUrl);
    const path = u.pathname.replace(/\/+$/, "");
    if (!path || path === "") return false;
    return u.hostname.replace(/^www\./i, "").toLowerCase().endsWith(domain.replace(/^www\./i, "").toLowerCase());
  } catch {
    return false;
  }
}

export interface CoverageEvaluation {
  verdict: DiagnosticVerdict;
  storeHealthStatus: StoreHealthStatus;
  siteType: "ecommerce" | "website";
  botBlocked: boolean;
  homepageLoaded: boolean;
  pixelsDetected: boolean;
  totalTagHitCount: number;
  productPageVerified: boolean;
  secondaryPageVerified: boolean;
  cartMutationVerified: boolean;
  checkoutInitiated?: boolean;
  criticalCount: number;
  advisoryCount: number;
  missingSteps: string[];
  headline: string;
  explanation: string;
}

/**
 * Honest Coverage Evaluator (Adaptive for Ecommerce Storefronts AND General Websites):
 * Guarantees a scan NEVER displays a fake green "PASS" when a site had no observed tags,
 * was blocked by a bot/WAF wall, or (for ecommerce) failed product/cart verification.
 */
export function evaluateScanCoverage(
  scan: Pick<ScanRecord, "domain" | "status" | "summary" | "bugs" | "bug_count">
): CoverageEvaluation {
  const summary: ScanSummary | null = scan.summary;
  const criticalBugs = (scan.bugs || []).filter((b) => b.severity !== "warning");
  const advisoryBugs = (scan.bugs || []).filter((b) => b.severity === "warning");
  const criticalCount =
    scan.bugs && scan.bugs.length > 0 ? criticalBugs.length : scan.bug_count || 0;
  const advisoryCount = advisoryBugs.length;

  const siteType: "ecommerce" | "website" =
    summary?.siteType === "website" ? "website" : "ecommerce";
  const botBlocked = Boolean(summary?.botBlocked);
  const homepageLoaded = scan.status === "completed" && !botBlocked;

  const totalTagHitCount = summary
    ? (summary.ga4HitCount || 0) +
      (summary.metaHitCount || 0) +
      (summary.tiktokHitCount || 0) +
      (summary.googleAdsHitCount || 0) +
      (summary.pinterestHitCount || 0) +
      (summary.snapchatHitCount || 0) +
      (summary.klaviyoHitCount || 0) +
      (summary.linkedinHitCount || 0)
    : 0;

  const pixelsDetected = Boolean(
    summary &&
      (totalTagHitCount > 0 ||
        summary.ga4Ids.length > 0 ||
        summary.metaIds.length > 0 ||
        summary.tiktokIds.length > 0 ||
        (summary.googleAdsIds?.length || 0) > 0 ||
        (summary.pinterestIds?.length || 0) > 0 ||
        (summary.snapchatIds?.length || 0) > 0 ||
        (summary.klaviyoIds?.length || 0) > 0 ||
        (summary.linkedinIds?.length || 0) > 0)
  );
  const productPageVerified = Boolean(
    summary &&
      (summary.productFound === true ||
        (summary.productFound !== false &&
          hasSpecificProductPath(summary.productUrl, scan.domain)))
  );
  const secondaryPageVerified = Boolean(summary?.secondaryPageVerified);
  const cartMutationVerified = Boolean(summary?.atcConfirmed);
  const checkoutInitiated = Boolean(summary?.checkoutConfirmed);

  if (botBlocked) {
    return {
      verdict: "unverified",
      storeHealthStatus: "warn",
      siteType,
      botBlocked: true,
      homepageLoaded: false,
      pixelsDetected,
      totalTagHitCount,
      productPageVerified: false,
      secondaryPageVerified: false,
      cartMutationVerified: false,
      checkoutInitiated: false,
      criticalCount,
      advisoryCount,
      missingSteps: [
        summary?.botBlockReason || "Automated WAF / CAPTCHA challenge blocked external headless inspection",
      ],
      headline: "BOT PROTECTION DETECTED · VERIFY IN CHROME EXTENSION",
      explanation: `${scan.domain} presented an automated bot/WAF challenge (${
        summary?.botBlockReason || "Cloudflare / WAF"
      }), preventing external headless Chromium from loading storefront scripts. Open ${scan.domain} directly in Chrome with the free PixelWarden extension to inspect live tags without bot blocks.`,
    };
  }

  const missingSteps: string[] = [];
  if (!pixelsDetected) {
    missingSteps.push(
      "No GA4, Meta, Google Ads, TikTok, Pinterest, Snapchat, Klaviyo, or LinkedIn tracking requests observed"
    );
  }
  if (siteType === "website") {
    if (!secondaryPageVerified) {
      missingSteps.push("Secondary internal page navigation was not verified");
    }
  } else {
    if (!productPageVerified) missingSteps.push("No ecommerce product page URL discovered");
    if (!cartMutationVerified) missingSteps.push("Add-to-Cart mutation was not confirmed");
  }

  if (criticalCount > 0) {
    return {
      verdict: "fail",
      storeHealthStatus: "fail",
      siteType,
      botBlocked: false,
      homepageLoaded,
      pixelsDetected,
      totalTagHitCount,
      productPageVerified,
      secondaryPageVerified,
      cartMutationVerified,
      checkoutInitiated,
      criticalCount,
      advisoryCount,
      missingSteps,
      headline: `FAIL · ${criticalCount} CRITICAL ${criticalCount === 1 ? "ISSUE" : "ISSUES"}`,
      explanation:
        "Confirmed high-impact tracking defects were captured during live browser execution.",
    };
  }

  if (siteType === "website") {
    if (pixelsDetected && secondaryPageVerified) {
      return {
        verdict: "pass",
        storeHealthStatus: "pass",
        siteType: "website",
        botBlocked: false,
        homepageLoaded,
        pixelsDetected,
        totalTagHitCount,
        productPageVerified: false,
        secondaryPageVerified: true,
        cartMutationVerified: false,
        checkoutInitiated: false,
        criticalCount: 0,
        advisoryCount,
        missingSteps: [],
        headline: "0 CRITICAL ISSUES · VERIFIED SCOPE",
        explanation:
          "PixelWarden verified your homepage, cookie consent transitions, and multi-page navigation across observed browser tags with 0 critical issues detected. Note: private server-side CAPI payloads and authenticated/paid checkouts require live Chrome Extension inspection or Purchase Reconciliation.",
      };
    }
    if (pixelsDetected) {
      return {
        verdict: "partial",
        storeHealthStatus: "warn",
        siteType: "website",
        botBlocked: false,
        homepageLoaded,
        pixelsDetected,
        totalTagHitCount,
        productPageVerified: false,
        secondaryPageVerified: false,
        cartMutationVerified: false,
        checkoutInitiated: false,
        criticalCount: 0,
        advisoryCount,
        missingSteps,
        headline: "PARTIAL CHECK · SINGLE PAGE VERIFIED",
        explanation:
          "Tracking tags fired cleanly on the homepage with zero critical issues, but a secondary internal page could not be verified automatically.",
      };
    }
    return {
      verdict: "unverified",
      storeHealthStatus: "warn",
      siteType: "website",
      botBlocked: false,
      homepageLoaded,
      pixelsDetected: false,
      totalTagHitCount: 0,
      productPageVerified: false,
      secondaryPageVerified,
      cartMutationVerified: false,
      checkoutInitiated: false,
      criticalCount: 0,
      advisoryCount,
      missingSteps,
      headline: "NO TRACKING TAGS OBSERVED",
      explanation:
        "PixelWarden loaded this website cleanly, but no GA4, Meta, Google Ads, LinkedIn, TikTok, Pinterest, Snapchat, or Klaviyo network beacons were observed. Confirm whether tracking is intentionally omitted, gated behind a consent banner, or server-side only.",
    };
  }

  if (pixelsDetected && productPageVerified && cartMutationVerified) {
    return {
      verdict: "pass",
      storeHealthStatus: "pass",
      siteType: "ecommerce",
      botBlocked: false,
      homepageLoaded,
      pixelsDetected,
      totalTagHitCount,
      productPageVerified,
      secondaryPageVerified: false,
      cartMutationVerified,
      checkoutInitiated,
      criticalCount: 0,
      advisoryCount,
      missingSteps: [],
      headline: "0 CRITICAL ISSUES · VERIFIED FUNNEL",
      explanation:
        "PixelWarden verified your homepage, cookie consent transitions, live product page, and confirmed Add-to-Cart mutation with 0 critical browser-telemetry issues detected. Note: server-side CAPI responses and paid Thank-You orders cannot be observed by an external crawler — use the Chrome Extension Side Panel or Purchase Reconciliation to verify checkout completion.",
    };
  }

  if (pixelsDetected) {
    return {
      verdict: "partial",
      storeHealthStatus: "warn",
      siteType: "ecommerce",
      botBlocked: false,
      homepageLoaded,
      pixelsDetected,
      totalTagHitCount,
      productPageVerified,
      secondaryPageVerified: false,
      cartMutationVerified,
      checkoutInitiated,
      criticalCount: 0,
      advisoryCount,
      missingSteps,
      headline: "PARTIAL CHECK · NOT FULLY TESTED",
      explanation:
        "Tracking tags were observed on loaded pages with 0 critical issues so far, but the automated crawler could not confirm Add-to-Cart (common on custom cart drawers, mandatory variant pickers, or login-gated stores). PixelWarden never issues a green Pass without verified cart coverage — use the free PixelWarden Chrome Extension Side Panel to click through Cart & Checkout directly in your browser for 100% coverage.",
    };
  }

  return {
    verdict: "unverified",
    storeHealthStatus: "warn",
    siteType: "ecommerce",
    botBlocked: false,
    homepageLoaded,
    pixelsDetected: false,
    totalTagHitCount: 0,
    productPageVerified,
    secondaryPageVerified: false,
    cartMutationVerified,
    checkoutInitiated,
    criticalCount: 0,
    advisoryCount,
    missingSteps,
    headline: "NOT TESTED · NO PIXELS OR FUNNEL OBSERVED",
    explanation:
      "No ad or analytics tracking traffic and no verified store checkout funnel were observed on this domain. Confirm the domain is an active storefront and that consent or bot-protection did not suppress scripts.",
  };
}
