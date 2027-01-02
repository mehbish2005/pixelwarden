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
  "COLLECTOR_HTTP_ERROR",
  "CONSENT_PRE_ACCEPT_META_FIRED",
  "GA4_CONSENT_STUCK_DENIED",
  "GA4_CONSENT_AD_SIGNALS_DENIED",
  "GA4_CONSENT_NO_POST_ACCEPT_UPDATE",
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
    .map((b) => {
      const stageSuffix =
        b.code === "COLLECTOR_HTTP_ERROR" && b.stage
          ? `@${String(b.stage).toLowerCase().trim()}`
          : "";
      return `${b.code}:${b.pixelId || "global"}${stageSuffix}`;
    })
    .sort();
  return [...new Set(keys)].join("|");
}

export interface RetestReceiptComparison {
  status: "resolved" | "partial_fix" | "still_failing" | "inconclusive";
  resolvedBugs: TelemetryBug[];
  remainingBugs: TelemetryBug[];
  unverifiedBugs: TelemetryBug[];
  newBugs: TelemetryBug[];
  baselineCriticalCount: number;
  retestCriticalCount: number;
  durationLabel: string;
  incomparableReason?: string;
}

function getMatchingMatrixRows(
  summary: ScanSummary,
  stageName: string,
  code: string,
  pixelId?: string
) {
  const matrix = Array.isArray(summary.eventMatrix) ? summary.eventMatrix : [];
  if (matrix.length === 0) return null;

  const stageRows = matrix.filter(
    (r) =>
      r.stage === stageName &&
      (r.destination === "GA4" || r.destination === "Meta Pixel")
  );

  if (pixelId) {
    const upper = pixelId.toUpperCase();
    return stageRows.filter((r) => (r.pixelId || "").toUpperCase() === upper);
  }
  if (code.startsWith("META_")) {
    return stageRows.filter((r) => r.destination === "Meta Pixel");
  }
  if (code.startsWith("GA4_") || code.startsWith("DATALAYER_")) {
    return stageRows.filter((r) => r.destination === "GA4");
  }
  return stageRows;
}

/**
 * Strict Stage-Specific Evidence Gate for Retest Fix Receipts & Recovery Alerts:
 * A prior defect may ONLY be marked resolved when the retest actually reached and exercised
 * the exact funnel stage, destination, and consent context where the defect occurred AND
 * received a confirmed terminal HTTP 2xx collector response (never closing on `attempted`,
 * redirect-only 302, HTTP 404 checkout, missing, or skipped stages!).
 */
export function didRetestVerifyBugStage(
  retest: Pick<ScanRecord, "domain" | "status" | "summary" | "bugs" | "bug_count">,
  bug: TelemetryBug
): boolean {
  if (retest.status !== "completed" || !retest.summary || retest.summary.botBlocked) {
    return false;
  }
  const summary = retest.summary;
  const cov = evaluateScanCoverage(retest);
  const code = String(bug.code || "").toUpperCase();
  const stage = String(bug.stage || "").toLowerCase();
  const matrix = Array.isArray(summary.eventMatrix) ? summary.eventMatrix : [];
  const hasMatrix = matrix.length > 0;

  // Baseline pixel missing -> must observe THAT exact pixel ID accepting terminal 2xx hits again
  if (code === "EXPECTED_GA4_PIXEL_MISSING") {
    if (hasMatrix) {
      const rows = matrix.filter(
        (r) =>
          r.destination === "GA4" &&
          (!bug.pixelId || r.pixelId.toUpperCase() === bug.pixelId.toUpperCase())
      );
      return rows.some((r) => r.status === "verified");
    }
    if (!bug.pixelId) return summary.ga4HitCount > 0;
    return (
      summary.ga4HitCount > 0 &&
      summary.ga4Ids.map((id) => id.toUpperCase()).includes(bug.pixelId.toUpperCase())
    );
  }
  if (code === "EXPECTED_META_PIXEL_MISSING") {
    if (hasMatrix) {
      const rows = matrix.filter(
        (r) =>
          r.destination === "Meta Pixel" &&
          (!bug.pixelId || r.pixelId === bug.pixelId)
      );
      return rows.some((r) => r.status === "verified");
    }
    if (!bug.pixelId) return summary.metaHitCount > 0;
    return summary.metaHitCount > 0 && summary.metaIds.includes(bug.pixelId);
  }

  // Collector HTTP errors -> MUST have 0 failed collector hits AND verify the exact failed stage (e.g. checkout!)
  if (code === "COLLECTOR_HTTP_ERROR") {
    if ((summary.failedCollectorHitCount || 0) !== 0) return false;
    const targetStage = stage.includes("checkout")
      ? "checkout"
      : stage.includes("add_to_cart") || stage.includes("cart")
        ? "add_to_cart"
        : stage.includes("product")
          ? "product_page"
          : stage.includes("homepage")
            ? "homepage"
            : "";

    if (targetStage === "checkout") {
      if (!summary.checkoutConfirmed) return false;
      if (typeof summary.checkoutHttpStatus === "number" && summary.checkoutHttpStatus >= 400) {
        return false;
      }
    } else if (targetStage === "add_to_cart") {
      if (!cov.productPageVerified || !cov.cartMutationVerified) return false;
    } else if (targetStage === "product_page") {
      if (!cov.productPageVerified) return false;
    }

    if (hasMatrix) {
      const relevant = matrix.filter(
        (r) =>
          (r.destination === "GA4" || r.destination === "Meta Pixel") &&
          (!targetStage || r.stage === targetStage) &&
          (!bug.pixelId || r.pixelId.toUpperCase() === bug.pixelId.toUpperCase())
      );
      if (relevant.length === 0) return false;
      return (
        relevant.every((r) => r.status !== "failed") &&
        (targetStage
          ? relevant.every((r) => r.status === "verified")
          : relevant.some((r) => r.status === "verified"))
      );
    }
    return cov.primaryPixelsDetected;
  }

  // Consent Mode v2 / pre-consent bugs -> require CMP banner evaluation AND fresh `granted` consent state
  // for that specific GA4 property (never clearing just because a banner was clicked with no updated state!)
  if (code.startsWith("CONSENT_") || code.startsWith("GA4_CONSENT_")) {
    const cmp = String(summary.consentAccepted || "").trim();
    if (!cmp || /no blocking cmp/i.test(cmp)) return false;

    if (code === "CONSENT_PRE_ACCEPT_META_FIRED") {
      return summary.metaHitCount > 0;
    }

    const states = Array.isArray(summary.propertyConsentStates)
      ? summary.propertyConsentStates
      : [];
    if (bug.pixelId) {
      const upper = bug.pixelId.toUpperCase();
      const match = states.find((s) => String(s.pixelId || "").toUpperCase() === upper);
      return Boolean(match && match.status === "granted");
    }
    return states.length > 0 && states.every((s) => s.status === "granted");
  }

  // Checkout bugs -> MUST have actually confirmed checkout load (HTTP 2xx) AND verified checkout event!
  if (
    stage.includes("checkout") ||
    code.includes("CHECKOUT") ||
    code.includes("BEGIN_CHECKOUT") ||
    code.includes("INITIATECHECKOUT")
  ) {
    if (!summary.checkoutConfirmed) return false;
    if (typeof summary.checkoutHttpStatus === "number" && summary.checkoutHttpStatus >= 400) {
      return false;
    }
    const matching = getMatchingMatrixRows(summary, "checkout", code, bug.pixelId);
    if (matching !== null) {
      return matching.length > 0 && matching.every((r) => r.status === "verified");
    }
    if (code.startsWith("META_")) return summary.metaHitCount > 0;
    if (code.startsWith("GA4_") || code.startsWith("DATALAYER_")) return summary.ga4HitCount > 0;
    return cov.primaryPixelsDetected;
  }

  // Cart / AddToCart bugs -> MUST confirm product page + cart mutation + verified add_to_cart/AddToCart row
  if (
    stage.includes("add_to_cart") ||
    code.includes("ADDTOCART") ||
    code.includes("ADD_TO_CART")
  ) {
    if (!cov.productPageVerified || !cov.cartMutationVerified) return false;
    const matching = getMatchingMatrixRows(summary, "add_to_cart", code, bug.pixelId);
    if (matching !== null) {
      return matching.length > 0 && matching.every((r) => r.status === "verified");
    }
    if (code.startsWith("META_")) return summary.metaHitCount > 0;
    if (code.startsWith("GA4_") || code.startsWith("DATALAYER_")) return summary.ga4HitCount > 0;
    return cov.primaryPixelsDetected;
  }

  // Product page / ViewContent / view_item bugs -> MUST verify product page + verified view_item/ViewContent row
  if (
    stage.includes("product") ||
    code.includes("VIEWCONTENT") ||
    code.includes("VIEW_ITEM")
  ) {
    if (!cov.productPageVerified) return false;
    const matching = getMatchingMatrixRows(summary, "product_page", code, bug.pixelId);
    if (matching !== null) {
      return matching.length > 0 && matching.every((r) => r.status === "verified");
    }
    if (code.startsWith("META_")) return summary.metaHitCount > 0;
    if (code.startsWith("GA4_") || code.startsWith("DATALAYER_")) return summary.ga4HitCount > 0;
    return cov.primaryPixelsDetected;
  }

  // Homepage / PageView / GTM bugs -> require loaded page + verified homepage event row
  if (hasMatrix) {
    const matching = getMatchingMatrixRows(summary, "homepage", code, bug.pixelId);
    if (matching && matching.length > 0) {
      return cov.homepageLoaded && matching.every((r) => r.status === "verified");
    }
  }
  if (code.startsWith("META_")) return cov.homepageLoaded && summary.metaHitCount > 0;
  if (code.startsWith("GA4_")) return cov.homepageLoaded && summary.ga4HitCount > 0;
  return cov.homepageLoaded && cov.pixelsDetected;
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

function extractNormalizedPath(rawUrl?: string | null): string {
  const s = String(rawUrl || "").trim();
  if (!s) return "";
  try {
    const u = new URL(s.startsWith("http") ? s : `https://${s}`);
    const p = u.pathname.replace(/\/+$/, "");
    return p ? p.toLowerCase() : "";
  } catch {
    return "";
  }
}

function extractPreviewThemeIdFromUrl(rawUrl?: string | null): string {
  const s = String(rawUrl || "").trim();
  if (!s) return "";
  try {
    const u = new URL(s.startsWith("http") ? s : `https://${s}`);
    return (
      u.searchParams.get("preview_theme_id") ||
      u.searchParams.get("pb") ||
      ""
    ).trim();
  } catch {
    return "";
  }
}

function extractTargetComparisonKey(scan: ScanRecord): {
  domain: string;
  isPreview: boolean;
  previewThemeId: string;
  explicitPath: string;
  productPath: string;
} {
  const domain = String(scan.domain || "").replace(/^www\./i, "").toLowerCase();
  const rawTarget = String(scan.summary?.targetUrl || "").trim();
  const rawProduct = String(scan.summary?.productUrl || "").trim();
  const previewThemeId =
    extractPreviewThemeIdFromUrl(rawTarget) ||
    extractPreviewThemeIdFromUrl(rawProduct);
  const explicitPath = extractNormalizedPath(rawTarget);
  const productPath = extractNormalizedPath(rawProduct);
  const isPreview = Boolean(scan.summary?.isPreviewUrl || previewThemeId);
  return { domain, isPreview, previewThemeId, explicitPath, productPath };
}

/**
 * "Find It, Explain It, Prove The Fix" — Stage-Verified Before/After Client Resolution Receipt Diff
 */
export function compareRetestAgainstBaseline(
  baseline: ScanRecord,
  retest: ScanRecord
): RetestReceiptComparison {
  const baseCrit = (baseline.bugs || []).filter((b) => b.severity !== "warning");
  const retestCrit = (retest.bugs || []).filter((b) => b.severity !== "warning");

  // Strict target comparability gate: require positive matches on domain, preview mode,
  // Shopify preview_theme_id, explicit target path, AND audited product path whenever
  // specified by the baseline scan so a retest on a different product or theme can NEVER
  // mark the baseline issue Resolved!
  const baseTarget = extractTargetComparisonKey(baseline);
  const retestTarget = extractTargetComparisonKey(retest);
  let incomparableReason = "";
  if (baseTarget.domain && retestTarget.domain && baseTarget.domain !== retestTarget.domain) {
    incomparableReason = `Retest targeted "${retestTarget.domain}" instead of baseline domain "${baseTarget.domain}".`;
  } else if (baseTarget.isPreview !== retestTarget.isPreview) {
    incomparableReason = baseTarget.isPreview
      ? "Baseline audited a Shopify draft theme preview, but the retest ran against the live storefront."
      : "Baseline audited the live storefront, but the retest targeted a draft preview theme.";
  } else if (
    baseTarget.previewThemeId &&
    retestTarget.previewThemeId !== baseTarget.previewThemeId
  ) {
    incomparableReason = retestTarget.previewThemeId
      ? `Retest targeted Shopify preview theme ID "${retestTarget.previewThemeId}" instead of baseline theme ID "${baseTarget.previewThemeId}".`
      : `Retest is missing the baseline Shopify preview theme ID "${baseTarget.previewThemeId}".`;
  } else if (
    baseTarget.explicitPath &&
    retestTarget.explicitPath !== baseTarget.explicitPath
  ) {
    incomparableReason = retestTarget.explicitPath
      ? `Retest targeted "${retestTarget.explicitPath}" instead of baseline path "${baseTarget.explicitPath}".`
      : `Retest dropped the baseline target path "${baseTarget.explicitPath}".`;
  } else if (
    baseTarget.productPath &&
    retestTarget.productPath !== baseTarget.productPath
  ) {
    incomparableReason = retestTarget.productPath
      ? `Retest audited product "${retestTarget.productPath}" instead of baseline product "${baseTarget.productPath}".`
      : `Retest did not verify the baseline product "${baseTarget.productPath}".`;
  }

  if (incomparableReason) {
    return {
      status: "inconclusive",
      resolvedBugs: [],
      remainingBugs: [],
      unverifiedBugs: baseCrit,
      newBugs: retestCrit,
      baselineCriticalCount: baseCrit.length,
      retestCriticalCount: retestCrit.length,
      durationLabel: formatDurationBetween(
        baseline.completed_at || baseline.created_at,
        retest.completed_at || retest.created_at
      ),
      incomparableReason,
    };
  }

  const baseMap = new Map(baseCrit.map((b) => [bugIdentity(b), b]));
  const retestMap = new Map(retestCrit.map((b) => [bugIdentity(b), b]));

  const resolvedBugs: TelemetryBug[] = [];
  const remainingBugs: TelemetryBug[] = [];
  const unverifiedBugs: TelemetryBug[] = [];
  const newBugs: TelemetryBug[] = [];

  for (const [key, bug] of baseMap.entries()) {
    if (retestMap.has(key)) {
      remainingBugs.push(retestMap.get(key)!);
    } else if (didRetestVerifyBugStage(retest, bug)) {
      resolvedBugs.push(bug);
    } else {
      // Stage was skipped or incomplete on retest -> keep open, NEVER mark resolved!
      unverifiedBugs.push(bug);
    }
  }
  for (const [key, bug] of retestMap.entries()) {
    if (!baseMap.has(key)) newBugs.push(bug);
  }

  let status: RetestReceiptComparison["status"] = "inconclusive";

  if (
    baseCrit.length > 0 &&
    remainingBugs.length === 0 &&
    unverifiedBugs.length === 0 &&
    newBugs.length === 0 &&
    resolvedBugs.length === baseCrit.length
  ) {
    status = "resolved";
  } else if (remainingBugs.length === 0 && newBugs.length === 0) {
    // Either baseline had 0 criticals or prior failing stage(s) were not exercised on retest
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
    unverifiedBugs,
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
  primaryPixelsDetected: boolean;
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
 * Guarantees a scan NEVER displays a fake green "PASS" when:
 * - No accepted primary tracking tags fired (e.g. only a lone Google Ads hit or failed 502 collector)
 * - Bot/WAF blocked the page
 * - Ecommerce product/cart verification fell short OR an expected GA4/Meta AddToCart event was missing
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

  const primaryTagHitCount = summary
    ? (summary.ga4HitCount || 0) +
      (summary.metaHitCount || 0) +
      (summary.tiktokHitCount || 0)
    : 0;

  const totalTagHitCount = summary
    ? primaryTagHitCount +
      (summary.googleAdsHitCount || 0) +
      (summary.pinterestHitCount || 0) +
      (summary.snapchatHitCount || 0) +
      (summary.klaviyoHitCount || 0) +
      (summary.linkedinHitCount || 0)
    : 0;

  const matrix = Array.isArray(summary?.eventMatrix) ? summary.eventMatrix : [];
  const hasMatrix = matrix.length > 0;
  const primaryMatrixRows = matrix.filter(
    (r) => r.destination === "GA4" || r.destination === "Meta Pixel"
  );
  const homepageMatrixRows = primaryMatrixRows.filter((r) => r.stage === "homepage");
  const productMatrixRows = primaryMatrixRows.filter((r) => r.stage === "product_page");
  const cartMatrixRows = primaryMatrixRows.filter((r) => r.stage === "add_to_cart");
  const checkoutMatrixRows = primaryMatrixRows.filter((r) => r.stage === "checkout");

  const unconfirmedHomepageRows = homepageMatrixRows.filter((r) => r.status !== "verified");
  const unconfirmedProductRows = productMatrixRows.filter((r) => r.status !== "verified");
  const unconfirmedCartRows = cartMatrixRows.filter((r) => r.status !== "verified");
  const unconfirmedCheckoutRows = checkoutMatrixRows.filter((r) => r.status !== "verified");

  const matrixHasVerifiedPrimary = primaryMatrixRows.some((r) => r.status === "verified");
  const primaryPixelsDetected = Boolean(
    primaryTagHitCount > 0 &&
      (!hasMatrix ||
        primaryMatrixRows.length === 0 ||
        matrixHasVerifiedPrimary ||
        (summary?.tiktokHitCount || 0) > 0)
  );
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
  const checkoutHttpFailed = Boolean(
    (typeof summary?.checkoutHttpStatus === "number" && summary.checkoutHttpStatus >= 400) ||
      /returned HTTP [45]\d\d/i.test(String(summary?.checkoutMethod || ""))
  );
  const checkoutTimedOut = Boolean(
    !checkoutHttpFailed &&
      (summary?.checkoutState === "timed_out" ||
        /timed out loading/i.test(String(summary?.checkoutMethod || "")))
  );
  const checkoutUnavailableFailed = Boolean(
    summary?.checkoutState === "failed" ||
      /unavailable|without (?:a rendered checkout view|usable checkout controls|interactive checkout controls)|loading shell|verfügbar|failed to load/i.test(
        String(summary?.checkoutMethod || "")
      )
  );
  const checkoutFailed = checkoutHttpFailed || checkoutUnavailableFailed;
  const checkoutBlocked = Boolean(
    !checkoutFailed &&
      !checkoutTimedOut &&
      (summary?.checkoutState === "blocked" ||
        summary?.checkoutGate === "otp_login_required" ||
        summary?.checkoutGate === "blocking_dialog" ||
        /otp\s*\/\s*login\s*gate|blocking_dialog|modal dialog covering/i.test(
          String(summary?.checkoutMethod || "")
        ))
  );
  const checkoutInitiated =
    Boolean(summary?.checkoutConfirmed) && !checkoutFailed && !checkoutBlocked && !checkoutTimedOut;
  const checkoutAttemptedNotReached = Boolean(
    !checkoutInitiated &&
      !checkoutFailed &&
      !checkoutBlocked &&
      !checkoutTimedOut &&
      (summary?.checkoutState === "attempted_not_reached" ||
        summary?.checkoutAttempted === true ||
        summary?.checkoutBeaconObserved === true ||
        /not reached|stayed on prior page|remained on screen|did not open/i.test(
          String(summary?.checkoutMethod || "")
        ))
  );

  const missingCartSignals = advisoryBugs.filter(
    (b) =>
      b.code === "GA4_ADD_TO_CART_NOT_FIRING" ||
      b.code === "META_ADD_TO_CART_NOT_FIRING"
  );
  const missingCheckoutSignals = advisoryBugs.filter(
    (b) =>
      b.code === "GA4_BEGIN_CHECKOUT_NOT_FIRING" ||
      b.code === "META_INITIATECHECKOUT_NOT_FIRING"
  );
  const hasMissingCartSignal = missingCartSignals.length > 0 || unconfirmedCartRows.length > 0;
  const hasUnconfirmedHomepageSignal = unconfirmedHomepageRows.length > 0;
  const hasUnconfirmedProductSignal = unconfirmedProductRows.length > 0;
  const hasUnconfirmedCheckoutSignal =
    checkoutInitiated &&
    (missingCheckoutSignals.length > 0 ||
      unconfirmedCheckoutRows.length > 0 ||
      (checkoutMatrixRows.length > 0 && !checkoutMatrixRows.some((r) => r.status === "verified")));
  const checkoutEventsVerified = checkoutInitiated && !hasUnconfirmedCheckoutSignal;

  if (botBlocked) {
    return {
      verdict: "unverified",
      storeHealthStatus: "warn",
      siteType,
      botBlocked: true,
      homepageLoaded: false,
      pixelsDetected,
      primaryPixelsDetected,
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
      "No accepted GA4, Meta, Google Ads, TikTok, Pinterest, Snapchat, Klaviyo, or LinkedIn tracking requests observed"
    );
  } else if (!primaryPixelsDetected) {
    missingSteps.push(
      "Only secondary ad/retention beacons fired (0 accepted GA4, Meta Pixel, or TikTok hits)"
    );
  }
  const formatUnconfirmedRow = (r: {
    destination: string;
    expectedEvent: string;
    pixelId: string;
    status: string;
    evidence: string;
  }) =>
    `${r.destination} ${r.expectedEvent}${r.pixelId ? ` (${r.pixelId})` : ""}: ${
      r.status === "attempted"
        ? r.evidence || "request sent without confirmed terminal 2xx response"
        : r.status === "failed"
          ? r.evidence || "collector returned an error"
          : "not observed"
    }`;

  if (hasUnconfirmedHomepageSignal) {
    missingSteps.push(
      `Homepage signal unconfirmed — ${unconfirmedHomepageRows.map(formatUnconfirmedRow).join("; ")}`
    );
  }
  if (siteType === "website") {
    if (!secondaryPageVerified) {
      missingSteps.push("Secondary internal page navigation was not verified");
    }
  } else {
    if (!productPageVerified) missingSteps.push("No ecommerce product page URL discovered");
    if (hasUnconfirmedProductSignal) {
      missingSteps.push(
        `Product page signal unconfirmed — ${unconfirmedProductRows.map(formatUnconfirmedRow).join("; ")}`
      );
    }
    if (!cartMutationVerified) missingSteps.push("Add-to-Cart mutation was not confirmed");
    if (unconfirmedCartRows.length > 0) {
      missingSteps.push(
        `Cart signal unconfirmed — ${unconfirmedCartRows.map(formatUnconfirmedRow).join("; ")}`
      );
    } else if (missingCartSignals.length > 0) {
      missingSteps.push(
        missingCartSignals
          .map((m) =>
            m.code === "META_ADD_TO_CART_NOT_FIRING"
              ? `Meta AddToCart${m.pixelId ? ` (${m.pixelId})` : ""} was not observed`
              : `GA4 add_to_cart${m.pixelId ? ` (${m.pixelId})` : ""} was not observed`
          )
          .join("; ")
      );
    }
    if (checkoutFailed) {
      missingSteps.push(
        summary?.checkoutMethod ||
          `Checkout failed to load (${summary?.checkoutHttpStatus ? `HTTP ${summary.checkoutHttpStatus}` : "unavailable"})`
      );
    } else if (checkoutTimedOut) {
      missingSteps.push(
        summary?.checkoutMethod ||
          "Checkout form timed out while loading (still hydrating past observation window)"
      );
    } else if (checkoutBlocked) {
      missingSteps.push(
        summary?.checkoutGate === "blocking_dialog"
          ? summary?.checkoutMethod || "Checkout controls were covered by a blocking modal dialog"
          : "Checkout attempted, but blocked by storefront login / OTP gate (verify in Chrome Extension)"
      );
    } else if (checkoutAttemptedNotReached) {
      missingSteps.push(
        summary?.checkoutMethod ||
          "Checkout was attempted, but a rendered checkout view did not open"
      );
    } else if (!checkoutInitiated) {
      missingSteps.push("Checkout initiation was not tested automatically");
    } else if (hasUnconfirmedCheckoutSignal) {
      if (unconfirmedCheckoutRows.length > 0) {
        missingSteps.push(
          `Checkout signal unconfirmed — ${unconfirmedCheckoutRows.map(formatUnconfirmedRow).join("; ")}`
        );
      } else {
        missingSteps.push(
          missingCheckoutSignals
            .map((m) =>
              m.code === "META_INITIATECHECKOUT_NOT_FIRING"
                ? `Meta InitiateCheckout${m.pixelId ? ` (${m.pixelId})` : ""} was not observed`
                : `GA4 begin_checkout${m.pixelId ? ` (${m.pixelId})` : ""} was not observed`
            )
            .join("; ")
        );
      }
    }
  }

  if (criticalCount > 0) {
    return {
      verdict: "fail",
      storeHealthStatus: "fail",
      siteType,
      botBlocked: false,
      homepageLoaded,
      pixelsDetected,
      primaryPixelsDetected,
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
    if (primaryPixelsDetected && secondaryPageVerified && !hasUnconfirmedHomepageSignal) {
      return {
        verdict: "pass",
        storeHealthStatus: "pass",
        siteType: "website",
        botBlocked: false,
        homepageLoaded,
        pixelsDetected,
        primaryPixelsDetected,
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
          "PixelWarden verified your landing page, cookie consent transitions, and multi-page navigation across accepted browser tags with 0 critical issues detected.",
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
        primaryPixelsDetected,
        totalTagHitCount,
        productPageVerified: false,
        secondaryPageVerified,
        cartMutationVerified: false,
        checkoutInitiated: false,
        criticalCount: 0,
        advisoryCount,
        missingSteps,
        headline: !primaryPixelsDetected
          ? "PARTIAL CHECK · UNCONFIRMED COLLECTOR OR SECONDARY TAGS"
          : hasUnconfirmedHomepageSignal
            ? "PARTIAL CHECK · HOMEPAGE SIGNAL UNCONFIRMED"
            : "PARTIAL CHECK · SINGLE PAGE VERIFIED",
        explanation: !primaryPixelsDetected
          ? "Requests were observed without a confirmed terminal HTTP 2xx primary GA4 or Meta Pixel response (or only secondary ad beacons fired)."
          : hasUnconfirmedHomepageSignal
            ? "One or more homepage page_view/PageView signals were missing or lacked a confirmed HTTP 2xx collector response."
            : "Tracking tags fired cleanly on the landing page with zero critical issues, but a secondary internal page could not be verified automatically.",
      };
    }
    return {
      verdict: "unverified",
      storeHealthStatus: "warn",
      siteType: "website",
      botBlocked: false,
      homepageLoaded,
      pixelsDetected: false,
      primaryPixelsDetected: false,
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
        "PixelWarden loaded this website cleanly, but no accepted GA4, Meta, Google Ads, LinkedIn, TikTok, Pinterest, Snapchat, or Klaviyo network beacons were observed.",
    };
  }

  if (
    primaryPixelsDetected &&
    !hasUnconfirmedHomepageSignal &&
    !hasUnconfirmedProductSignal &&
    productPageVerified &&
    cartMutationVerified &&
    !hasMissingCartSignal &&
    !checkoutFailed &&
    !checkoutTimedOut &&
    !checkoutBlocked &&
    !checkoutAttemptedNotReached &&
    !hasUnconfirmedCheckoutSignal
  ) {
    return {
      verdict: "pass",
      storeHealthStatus: "pass",
      siteType: "ecommerce",
      botBlocked: false,
      homepageLoaded,
      pixelsDetected,
      primaryPixelsDetected,
      totalTagHitCount,
      productPageVerified,
      secondaryPageVerified: false,
      cartMutationVerified,
      checkoutInitiated: checkoutEventsVerified,
      criticalCount: 0,
      advisoryCount,
      missingSteps: checkoutEventsVerified ? [] : ["Checkout wasn't tested automatically"],
      headline: checkoutEventsVerified
        ? "0 CRITICAL ISSUES · FULL FUNNEL VERIFIED"
        : "0 CRITICAL ISSUES · CART FUNNEL VERIFIED",
      explanation: checkoutEventsVerified
        ? "Homepage, consent banner, product page, confirmed Add-to-Cart, and checkout initiation all passed with confirmed HTTP 2xx browser beacons and 0 critical issues."
        : "Homepage, consent banner, product page, and confirmed Add-to-Cart passed with confirmed HTTP 2xx browser beacons and 0 critical issues. Checkout wasn't tested automatically — use the Chrome Extension Side Panel or Purchase Reconciliation to verify checkout & Thank-You orders.",
    };
  }

  if (pixelsDetected) {
    const partialHeadline = checkoutFailed
      ? "PARTIAL CHECK · CHECKOUT FAILED TO LOAD"
      : checkoutTimedOut
        ? "PARTIAL CHECK · CHECKOUT TIMED OUT LOADING"
        : checkoutBlocked
          ? summary?.checkoutGate === "blocking_dialog"
            ? "PARTIAL CHECK · CHECKOUT BLOCKED BY MODAL DIALOG"
            : "PARTIAL CHECK · CHECKOUT BLOCKED BY LOGIN GATE"
          : checkoutAttemptedNotReached
            ? "PARTIAL CHECK · CHECKOUT ATTEMPTED BUT NOT REACHED"
            : hasUnconfirmedCheckoutSignal
              ? "PARTIAL CHECK · CHECKOUT SIGNAL UNCONFIRMED"
              : hasMissingCartSignal
                ? "PARTIAL CHECK · CART SIGNAL UNCONFIRMED"
                : hasUnconfirmedHomepageSignal
                  ? "PARTIAL CHECK · HOMEPAGE SIGNAL UNCONFIRMED"
                  : hasUnconfirmedProductSignal
                    ? "PARTIAL CHECK · PRODUCT SIGNAL UNCONFIRMED"
                    : !primaryPixelsDetected
                      ? "PARTIAL CHECK · UNCONFIRMED COLLECTOR OR SECONDARY TAGS"
                      : "PARTIAL CHECK · INCOMPLETE FUNNEL COVERAGE";

    const partialExplanation = checkoutFailed
      ? `Checkout was attempted, but failed to render interactive checkout controls (${summary?.checkoutMethod || `HTTP ${summary?.checkoutHttpStatus || "error"}`}), so checkout tracking could not be verified.`
      : checkoutTimedOut
        ? `Checkout was attempted, but the checkout form remained in a loading state past the observation timeout (${summary?.checkoutMethod || "still loading"}), so checkout tracking could not be confirmed.`
        : checkoutBlocked
          ? summary?.checkoutGate === "blocking_dialog"
            ? `Checkout was attempted, but a blocking modal dialog covered the checkout controls (${summary?.checkoutMethod || "blocking overlay"}), preventing verified checkout interaction.`
            : "Homepage, consent banner, product page, and confirmed Add-to-Cart passed, but checkout was attempted and blocked by a storefront login/OTP gate. Use the PixelWarden Chrome Extension in a signed-in browser session to complete checkout verification."
          : checkoutAttemptedNotReached
          ? `Checkout was attempted, but the browser did not open a rendered checkout view (${summary?.checkoutMethod || "stayed on prior page"}), so checkout tracking could not be confirmed.`
          : hasUnconfirmedCheckoutSignal
            ? `Checkout was reached, but one or more expected checkout events were missing or lacked a confirmed terminal HTTP 2xx collector response (${
                unconfirmedCheckoutRows.length > 0
                  ? unconfirmedCheckoutRows.map(formatUnconfirmedRow).join("; ")
                  : missingCheckoutSignals.map((m) => m.code).join(", ")
              }).`
            : hasMissingCartSignal
              ? `Cart mutation was confirmed, but ${
                  unconfirmedCartRows.length > 0
                    ? unconfirmedCartRows.map(formatUnconfirmedRow).join("; ")
                    : missingCartSignals
                        .map((m) =>
                          m.code === "META_ADD_TO_CART_NOT_FIRING"
                            ? `Meta AddToCart${m.pixelId ? ` (${m.pixelId})` : ""}`
                            : `GA4 add_to_cart${m.pixelId ? ` (${m.pixelId})` : ""}`
                        )
                        .join(" and ")
                }.${
                  checkoutInitiated
                    ? ""
                    : checkoutBlocked
                      ? " Checkout was blocked by a login/OTP gate."
                      : checkoutFailed
                        ? " Checkout failed to load."
                        : checkoutAttemptedNotReached
                          ? " Checkout was attempted but did not open."
                          : " Checkout wasn't tested."
                } Verify server-side CAPI/sGTM or run a guided Chrome Extension check.`
              : hasUnconfirmedHomepageSignal
                ? `One or more expected homepage page_view/PageView signals were not verified with a confirmed HTTP 2xx response (${unconfirmedHomepageRows.map(formatUnconfirmedRow).join("; ")}).`
                : hasUnconfirmedProductSignal
                  ? `One or more expected product page events (view_item / ViewContent) were missing or lacked a confirmed terminal HTTP 2xx collector response (${unconfirmedProductRows.map(formatUnconfirmedRow).join("; ")}).`
                  : !primaryPixelsDetected
                    ? "No primary GA4 or Meta Pixel request received a confirmed terminal HTTP 2xx response (or only secondary beacons fired). PixelWarden does not issue a green Pass without confirmed primary tracking delivery."
                    : "Tracking tags were observed on loaded pages with 0 critical issues so far, but the automated crawler could not confirm Add-to-Cart. Use the free PixelWarden Chrome Extension Side Panel to click through Cart & Checkout directly in your browser for 100% coverage.";

    return {
      verdict: "partial",
      storeHealthStatus: "warn",
      siteType: "ecommerce",
      botBlocked: false,
      homepageLoaded,
      pixelsDetected,
      primaryPixelsDetected,
      totalTagHitCount,
      productPageVerified,
      secondaryPageVerified: false,
      cartMutationVerified,
      checkoutInitiated: checkoutEventsVerified,
      criticalCount: 0,
      advisoryCount,
      missingSteps,
      headline: partialHeadline,
      explanation: partialExplanation,
    };
  }

  if (checkoutInitiated || cartMutationVerified || productPageVerified) {
    const reachedLabel = checkoutInitiated
      ? "CHECKOUT REACHED · NO TRACKING SIGNALS OBSERVED"
      : cartMutationVerified
        ? "CART CONFIRMED · NO TRACKING SIGNALS OBSERVED"
        : "PRODUCT REACHED · NO TRACKING SIGNALS OBSERVED";
    const reachedSteps: string[] = [];
    if (productPageVerified) reachedSteps.push("product page");
    if (cartMutationVerified) reachedSteps.push("confirmed add-to-cart");
    if (checkoutInitiated) reachedSteps.push("checkout");
    return {
      verdict: "unverified",
      storeHealthStatus: "warn",
      siteType: "ecommerce",
      botBlocked: false,
      homepageLoaded,
      pixelsDetected: false,
      primaryPixelsDetected: false,
      totalTagHitCount: 0,
      productPageVerified,
      secondaryPageVerified: false,
      cartMutationVerified,
      checkoutInitiated,
      criticalCount: 0,
      advisoryCount,
      missingSteps,
      headline: reachedLabel,
      explanation: `PixelWarden verified the storefront funnel (${reachedSteps.join(" -> ")}), but zero accepted GA4, Meta, or ad-pixel network requests were observed in this browser session. Confirm whether tracking tags are installed, gated behind a consent banner, or server-side only.`,
    };
  }

  return {
    verdict: "unverified",
    storeHealthStatus: "warn",
    siteType: "ecommerce",
    botBlocked: false,
    homepageLoaded,
    pixelsDetected: false,
    primaryPixelsDetected: false,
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
      "No accepted ad or analytics tracking traffic and no verified store checkout funnel were observed on this domain. Confirm the domain is an active storefront and that consent or bot-protection did not suppress scripts.",
  };
}
