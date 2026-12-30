export type PlanTier = "free" | "starter" | "agency" | "scale";
export type PlanStatus = "active" | "past_due" | "canceled";
export type StoreHealthStatus = "pass" | "warn" | "fail" | "pending";
export type ScanRunStatus = "queued" | "running" | "completed" | "failed";

export interface UserProfile {
  id: string;
  email: string;
  full_name: string | null;
  company_name: string | null;
  plan_tier: PlanTier;
  plan_status: PlanStatus;
  store_limit: number;
  razorpay_customer_id: string | null;
  razorpay_subscription_id: string | null;
  current_period_end: string | null;
  referred_by_code: string | null;
  is_partner: boolean;
  partner_code: string | null;
  creator_grant?: boolean;
  created_at: string;
}

export interface MonitoredStore {
  id: string;
  user_id: string;
  domain: string;
  label: string;
  alert_email: string;
  alerts_enabled: boolean;
  expected_ga4_ids: string[];
  expected_meta_ids: string[];
  pinned_product_url: string | null;
  last_status: StoreHealthStatus;
  last_bug_count: number;
  last_scan_id: string | null;
  last_scanned_at: string | null;
  last_attempt_at?: string | null;
  consecutive_failures?: number;
  last_alerted_fingerprint?: string | null;
  last_alerted_at?: string | null;
  created_at: string;
}

export interface TelemetryBug {
  code: string;
  stage: string;
  url: string;
  detail: string;
  severity?: "critical" | "warning";
  pixelId?: string;
  occurrences?: number;
  affectedStages?: string[];
  plainEnglishImpact?: string;
  fixSteps?: string[];
}

export type DiagnosticVerdict = "pass" | "fail" | "partial" | "unverified";

export interface PropertyConsentState {
  pixelId: string;
  preState: {
    raw: string;
    ad_storage: string;
    analytics_storage: string;
    ad_user_data: string;
    ad_personalization: string;
    configured?: boolean;
    unknownEncoding?: boolean;
  } | null;
  postState: {
    raw: string;
    ad_storage: string;
    analytics_storage: string;
    ad_user_data: string;
    ad_personalization: string;
    configured?: boolean;
    unknownEncoding?: boolean;
  } | null;
  status:
    | "granted"
    | "stuck_denied"
    | "ad_signals_denied"
    | "no_post_accept_update"
    | "not_configured"
    | "unknown";
}

export interface EventMatrixEntry {
  stage: string;
  action: string;
  destination: string;
  pixelId: string;
  expectedEvent: string;
  status: "verified" | "attempted" | "missing" | "failed" | "not_tested";
  httpStatus: number | null;
  deliveryState: "endpoint_accepted" | "failed" | "attempted" | "not_observed";
  consentState?: string;
  evidence: string;
}

export interface ScanTimingMs {
  firstEvidenceMs: number | null;
  homepageMs: number;
  consentMs: number;
  productMs: number;
  cartMs: number;
  checkoutMs: number;
  pngMs: number;
  totalBrowserMs: number;
}

export interface ScanSummary {
  targetUrl?: string;
  isPreviewUrl?: boolean;
  isPrivate?: boolean;
  triggeredByUserId?: string | null;
  pendingPublicProofCleanup?: string | null;
  proofStatus?: "pending" | "attached" | "failed";
  proofError?: string | null;
  previewCoverageNote?: string;
  siteType?: "ecommerce" | "website";
  detectedPlatform?: string;
  botBlocked?: boolean;
  botBlockReason?: string;
  ga4Ids: string[];
  metaIds: string[];
  tiktokIds: string[];
  googleAdsIds?: string[];
  pinterestIds?: string[];
  snapchatIds?: string[];
  klaviyoIds?: string[];
  linkedinIds?: string[];
  ga4HitCount: number;
  metaHitCount: number;
  tiktokHitCount: number;
  googleAdsHitCount?: number;
  pinterestHitCount?: number;
  snapchatHitCount?: number;
  klaviyoHitCount?: number;
  linkedinHitCount?: number;
  failedCollectorHitCount?: number;
  observationWindowTruncated?: boolean;
  propertyConsentStates?: PropertyConsentState[];
  eventMatrix?: EventMatrixEntry[];
  productFound?: boolean;
  secondaryPageUrl?: string;
  secondaryPageVerified?: boolean;
  atcConfirmed: boolean;
  atcMethod: string;
  checkoutAttempted?: boolean;
  checkoutState?:
    | "verified"
    | "blocked"
    | "failed"
    | "timed_out"
    | "attempted_not_reached"
    | "not_attempted";
  checkoutConfirmed?: boolean;
  checkoutBeaconObserved?: boolean;
  checkoutHttpStatus?: number | null;
  checkoutGate?: string;
  checkoutMethod?: string;
  checkoutUrl?: string;
  timingMs?: ScanTimingMs | null;
  metaEventIdCount?: number;
  metaConversionEventCount?: number;
  consentAccepted: string;
  productUrl: string;
  ga4SampleHits: string[];
  metaSampleHits: string[];
  extraSampleHits?: string[];
  warnings: string[];
  verdict?: DiagnosticVerdict;
}

export type TelemetryEventKind = "shopify_order" | "checkout_pixel";

export interface PurchaseReconciliationRow {
  orderRef: string;
  valueAmount: number;
  currency: string;
  shopifyOrderSeen: boolean;
  checkoutPixelSeen: boolean;
  hasGa4Purchase: boolean;
  hasMetaPurchase: boolean;
  hasMetaEventId: boolean;
  metaBrowserEventId?: string | null;
  metaServerEventId?: string | null;
  recordedAt: string;
}

export interface PurchaseReconciliationStats {
  storeId: string;
  domain: string;
  tableReady: boolean;
  ingestToken: string;
  windowDays: number;
  shopifyOrdersCount: number;
  checkoutPixelsCount: number;
  matchedOrdersCount: number;
  matchRatePct: number | null;
  ga4PurchaseCount: number;
  metaPurchaseCount: number;
  metaEventIdPairedCount: number;
  recentOrders: PurchaseReconciliationRow[];
}

export interface ScanRecord {
  id: string;
  store_id: string | null;
  user_id: string | null;
  is_private?: boolean;
  retest_of_scan_id?: string | null;
  execution_mode?: "ondemand" | "scheduled";
  lease_expires_at?: string | null;
  domain: string;
  status: ScanRunStatus;
  bug_count: number;
  summary: ScanSummary | null;
  bugs: TelemetryBug[];
  proof_png_url: string | null;
  error_message: string | null;
  created_at: string;
  completed_at: string | null;
}

export interface SupportTicket {
  id: string;
  ticket_code: string;
  user_id: string | null;
  email: string;
  plan_tier: PlanTier;
  priority: "agency_priority" | "store_standard" | "general";
  category: string;
  store_domain: string | null;
  subject: string;
  message: string;
  status: "open" | "in_progress" | "resolved";
  created_at: string;
}

export interface PartnerReferral {
  id: string;
  partner_code: string;
  referred_user_email: string;
  plan_tier: PlanTier;
  amount_usd: number;
  commission_usd: number;
  status: "pending" | "payable" | "paid" | "voided" | "refunded";
  created_at: string;
}

export interface PartnerLedgerBreakdown {
  pendingUsd: number;
  payableUsd: number;
  paidUsd: number;
  voidedUsd: number;
  verifiedEarnedUsd: number;
}

export interface PlanDefinition {
  name: string;
  badge?: string;
  priceUsd: number;
  allocationLabel: string;
  storeLimit: number;
  dailyFreeScans: number;
  sweepIntervalHours: number | null;
  sweepCadence: string;
  retentionLabel: string;
  slaLabel: string;
  ctaLabel: string;
  ctaSubnote: string;
  description: string;
  features: { label: string; detail?: string }[];
}

export const PLAN_LIMITS: Record<PlanTier, PlanDefinition> = {
  free: {
    name: "Free",
    priceUsd: 0,
    allocationLabel: "3 live storefront audits / day",
    storeLimit: 0,
    dailyFreeScans: 3,
    sweepIntervalHours: null,
    sweepCadence: "Manual on-demand only",
    retentionLabel: "7-day report history",
    slaLabel: "48h email response",
    ctaLabel: "Run free live audit",
    ctaSubnote: "No credit card required · Instant browser report",
    description:
      "Diagnose any public storefront in 35 seconds with honest 4-stage funnel coverage before enabling recurring monitoring.",
    features: [
      {
        label: "3 live headless Chromium audits per 24 hours",
        detail: "Verifies Homepage, CMP banner, Product Page & Cart mutation",
      },
      {
        label: "Grouped GA4, Meta Pixel & dataLayer findings",
        detail: "Separates critical conversion breaks from catalog advisories",
      },
      {
        label: "Shareable read-only diagnostic link",
        detail: "Send exact network evidence directly to your developer",
      },
      {
        label: "Downloadable Proof Card PNG",
        detail: "Visual evidence for every Pass, Partial, or Fail audit",
      },
      {
        label: "1-click Retest & Verify Fix receipt",
        detail: "Confirm a fix resolved the exact broken beacon",
      },
      { label: "Email support (48h response)" },
    ],
  },
  starter: {
    name: "Starter",
    priceUsd: 49,
    allocationLabel: "Up to 3 storefronts included",
    storeLimit: 3,
    dailyFreeScans: 60,
    sweepIntervalHours: 24,
    sweepCadence: "Daily automated 24h checks",
    retentionLabel: "90-day audit archive",
    slaLabel: "Under 12h response",
    ctaLabel: "Start Starter plan",
    ctaSubnote: "$16.33 / store · No theme scripts · Cancel anytime",
    description:
      "Built for DTC founders and in-house growth teams catching broken GA4 and Meta tracking after theme updates and app installs.",
    features: [
      {
        label: "Daily automated Chromium funnel checks (every 24h)",
        detail: "Full Homepage → CMP → Product → Cart verification every day",
      },
      {
        label: "Up to 3 monitored storefronts",
        detail: "Deep Shopify / Shopify Plus support + WooCommerce & custom stores",
      },
      {
        label: "Store-specific expected pixel baseline & pinned product URL",
        detail: "Alerts immediately if your expected GA4 or Meta ID disappears",
      },
      {
        label: "Smart deduplicated email alerts & recovery notices",
        detail: "Emails only on new regressions or verified recovery—zero spam",
      },
      {
        label: "Up to 60 on-demand deploy retests per day",
        detail: "Verify theme or tag fixes in 35 seconds with Before/After proof",
      },
      { label: "90-day audit history & 12h engineering SLA" },
    ],
  },
  agency: {
    name: "Agency",
    badge: "Founding rate",
    priceUsd: 99,
    allocationLabel: "Up to 15 client stores included",
    storeLimit: 15,
    dailyFreeScans: 250,
    sweepIntervalHours: 12,
    sweepCadence: "Twice-daily 12h checks + deploy retests",
    retentionLabel: "1-year audit retention",
    slaLabel: "Under 4h priority response",
    ctaLabel: "Lock $99/mo Agency rate",
    ctaSubnote: "$6.60 / store · Client Fix Receipts & Weekly Summaries",
    description:
      "Built for performance and CRO agencies to find client tracking breaks fast, hand developers exact proof, and send clients verified fix receipts.",
    features: [
      {
        label: "Twice-daily automated checks (every 12h) + 250 daily retests",
        detail: "Catches Friday theme deploys before weekend ad spend wastes",
      },
      {
        label: "Up to 15 monitored client stores in one matrix",
        detail: "Custom expected GA4/Meta IDs & pinned in-stock SKU per client",
      },
      {
        label: "Client-ready Before / After Verified Fix Receipts",
        detail: "Shareable dated resolution proof + PDF print for client Slack & QBRs",
      },
      {
        label: "Weekly Client Health Summary (1-click copy)",
        detail: "Prove ongoing protection to clients even when nothing breaks",
      },
      {
        label: "First-party GTM endpoint & Meta event_id deduplication QA",
        detail: "Checks browser event_id presence, duplicate firings & CMP consent",
      },
      { label: "1-year audit retention & priority under-4h engineering SLA" },
    ],
  },
  scale: {
    name: "Scale",
    priceUsd: 299,
    allocationLabel: "Up to 50 stores · 6-hour checks",
    storeLimit: 50,
    dailyFreeScans: 800,
    sweepIntervalHours: 6,
    sweepCadence: "6-hour automated checks (4x daily)",
    retentionLabel: "Full audit archive",
    slaLabel: "Under 1h dedicated SLA",
    ctaLabel: "Activate Scale plan",
    ctaSubnote: "$5.98 / store · 6-hour checks & under-1h SLA",
    description:
      "For larger ecommerce agencies and multi-brand operators managing up to 50 high-spend storefronts where fast detection is mandatory.",
    features: [
      {
        label: "High-frequency 6-hour automated checks (4x daily)",
        detail: "Fast regression detection across active promo & BFCM campaigns",
      },
      {
        label: "Up to 50 monitored storefronts included",
        detail: "Expandable custom quota with volume agency billing",
      },
      {
        label: "Up to 800 manual deploy retests per day (fair-use)",
        detail: "Verify multi-client releases rapidly with Before/After fix receipts",
      },
      {
        label: "Client-ready Before/After Fix Receipts & Weekly Summaries",
        detail: "Shareable dated resolution proof & PDF printouts for every client",
      },
      {
        label: "Custom per-client alert routing, baselines & regression history",
        detail: "Track first-seen, resolved timestamps & 7-day store reliability",
      },
      { label: "Dedicated onboarding & priority under-1h engineering SLA" },
    ],
  },
};

export const CHROME_WEB_STORE_URL =
  "https://chromewebstore.google.com/detail/pixelwarden-%E2%80%94-pixel-helpe/bhjgkaomkobibbljjfimlpjnobbjnnmj";

export function normalizePlanTier(raw: unknown): PlanTier {
  const s = String(raw || "free").toLowerCase();
  if (s === "store" || s === "starter") return "starter";
  if (s === "agency") return "agency";
  if (s === "scale" || s === "enterprise") return "scale";
  return "free";
}
