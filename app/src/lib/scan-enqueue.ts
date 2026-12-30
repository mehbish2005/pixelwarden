import {
  countRecentScans24h,
  countRetestsForBaseline,
  createScanRecord,
  extractExactTargetUrl,
  hasActiveStoreScan,
  isValidDomain,
  listUserStores,
  normalizeDomain,
} from "./data";
import { dispatchLiveScan } from "./scanner-runner";
import { assertSafePublicDomain, checkRateLimit } from "./security";
import { PLAN_LIMITS, type MonitoredStore, type PlanTier, type ScanRecord, type UserProfile } from "./types";

export interface EnqueueScanParams {
  user: UserProfile | null;
  ip: string;
  domainInput?: string | null;
  storeId?: string | null;
  isPrivate?: boolean;
  ownerUserId?: string | null;
  triggeredByUserId?: string | null;
  pinnedProductUrl?: string | null;
  retestOfScanId?: string | null;
  allowReservedFixRetest?: boolean;
  skipBurstCheck?: boolean;
}

export interface EnqueueScanResult {
  ok: boolean;
  status: number;
  error?: string;
  code?: string;
  retryAfterSeconds?: number;
  scan?: ScanRecord;
  runnerMode?: "warm-worker" | "github-actions" | "local-chromium" | "unavailable";
  quota?: { used24h: number; dailyLimit: number };
}

/**
 * Unified Central Scan Enqueue Service used by EVERY scan trigger
 * (`/api/scans`, `/api/stores`, `/api/stores/[id]`, `/api/scans/[id]/retest`):
 * - Enforces short-window burst guard & DB-backed rolling 24h daily quota
 * - For monitored store scans:
 *   - Proves store ownership & active paid subscription
 *   - Strictly derives domain, pinned_product_url & alert_email from the store record
 *   - Rejects conflicting domain input (HTTP 400)
 *   - Enforces active lease in-flight lock (HTTP 409) to prevent duplicate browser jobs
 * - Enforces DNS-backed SSRF check before dispatching headless Chromium
 */
export async function enqueueLiveScan(
  params: EnqueueScanParams
): Promise<EnqueueScanResult> {
  const { user, ip } = params;
  const tier: PlanTier = user?.plan_tier || "free";
  const dailyLimit = PLAN_LIMITS[tier].dailyFreeScans;

  // 1. Short-window burst guard
  if (!params.skipBurstCheck) {
    const burstKey = user ? `scan:burst:user:${user.id}` : `scan:burst:anon:${ip}`;
    const burstMax = tier === "free" ? 5 : 20;
    const burst = checkRateLimit(burstKey, burstMax, 10 * 60 * 1000);
    if (!burst.allowed) {
      return {
        ok: false,
        status: 429,
        code: "BURST_LIMIT",
        retryAfterSeconds: burst.retryAfterSeconds,
        error:
          "Too many scans launched in a short burst. Wait a few minutes before retrying.",
      };
    }
  }

  // 2. Persistent rolling 24h daily quota check (with 1 complimentary reserved retest for a newly caught issue)
  const used24h = await countRecentScans24h({
    userId: user?.id || null,
    requesterIp: ip,
  });
  let usingComplimentaryRetest = false;
  if (used24h >= dailyLimit) {
    if (params.allowReservedFixRetest && params.retestOfScanId) {
      const priorRetests = await countRetestsForBaseline(params.retestOfScanId);
      if (priorRetests === 0) {
        usingComplimentaryRetest = true;
      }
    }
    if (!usingComplimentaryRetest) {
      const msg =
        tier === "free"
          ? `Free plan limit reached (${dailyLimit} live audits per 24 hours). Upgrade to Starter ($49/mo) or Agency ($99/mo) for scheduled monitoring and higher daily limits.`
          : `Daily scan quota reached (${dailyLimit} manual audits per 24 hours on ${PLAN_LIMITS[tier].name}).`;
      return {
        ok: false,
        status: 429,
        code: "DAILY_QUOTA_EXCEEDED",
        retryAfterSeconds: 3600,
        error: msg,
      };
    }
  }

  // 3. Monitored store ownership, active subscription, domain integrity & in-flight lock
  let ownedStore: MonitoredStore | null = null;
  let targetDomain = "";
  let exactTargetUrl: string | null = null;

  if (params.storeId) {
    if (!user) {
      return { ok: false, status: 401, error: "Unauthorized store reference." };
    }
    if (user.plan_status !== "active" || user.plan_tier === "free") {
      return {
        ok: false,
        status: 403,
        code: "SUBSCRIPTION_INACTIVE",
        error:
          "An active paid subscription (Starter, Agency, or Scale) is required to run monitored store scans.",
      };
    }
    const ownedStores = await listUserStores(user.id);
    const match = ownedStores.find((s) => s.id === String(params.storeId));
    if (!match) {
      return { ok: false, status: 404, error: "Store not found." };
    }
    ownedStore = match;

    // Reject conflicting domain input if caller explicitly passed a different domain
    if (params.domainInput && String(params.domainInput).trim()) {
      const suppliedDomain = normalizeDomain(String(params.domainInput));
      if (suppliedDomain !== ownedStore.domain) {
        return {
          ok: false,
          status: 400,
          code: "STORE_DOMAIN_MISMATCH",
          error: `Domain "${suppliedDomain}" does not match monitored store "${ownedStore.domain}".`,
        };
      }
      exactTargetUrl = extractExactTargetUrl(String(params.domainInput));
    }

    // In-flight duplicate lock (blocks spamming overlapping browser scans for the same store)
    const alreadyRunning = await hasActiveStoreScan(ownedStore.id);
    if (alreadyRunning) {
      return {
        ok: false,
        status: 409,
        code: "SCAN_IN_PROGRESS",
        error: `A browser audit is already running for ${ownedStore.domain}. Wait for it to finish before launching another.`,
      };
    }

    targetDomain = ownedStore.domain;
  } else {
    const rawInput = String(params.domainInput || "").trim();
    targetDomain = normalizeDomain(rawInput);
    exactTargetUrl = extractExactTargetUrl(rawInput);
    if (!isValidDomain(targetDomain)) {
      return {
        ok: false,
        status: 400,
        error: "Enter a valid store domain or URL (for example: allbirds.com or a Shopify preview link).",
      };
    }
  }

  // 4. DNS-backed SSRF Protection
  const ssrfCheck = await assertSafePublicDomain(targetDomain);
  if (!ssrfCheck.safe) {
    return {
      ok: false,
      status: 400,
      error: ssrfCheck.reason || "Domain failed security validation.",
    };
  }

  // 5. Create scan record preserving workspace ownership (`ownerUserId` ALWAYS takes precedence over a
  //    signed-in share-link recipient!) and recording `triggeredByUserId` separately!
  const scan = await createScanRecord({
    domain: targetDomain,
    userId: params.ownerUserId || user?.id || null,
    triggeredByUserId:
      params.triggeredByUserId ||
      (params.ownerUserId && user?.id && user.id !== params.ownerUserId ? user.id : null),
    storeId: ownedStore?.id || null,
    isPrivate: Boolean(params.isPrivate || ownedStore?.id),
    requesterIp: ip,
    retestOfScanId: params.retestOfScanId || null,
    executionMode: "ondemand",
    targetUrl: exactTargetUrl,
  });

  const dispatch = await dispatchLiveScan({
    scanId: scan.id,
    domain: targetDomain,
    targetUrl: exactTargetUrl,
    storeId: ownedStore?.id || null,
    pinnedProductUrl: params.pinnedProductUrl || ownedStore?.pinned_product_url || null,
    alertEmail: ownedStore
      ? ownedStore.alerts_enabled
        ? ownedStore.alert_email
        : null
      : user?.email || null,
  });

  if (dispatch.mode === "unavailable") {
    return {
      ok: false,
      status: 503,
      error:
        dispatch.error ||
        "Scanner runner could not be reached. Please try again shortly.",
      scan: { ...scan, status: "failed", error_message: dispatch.error || null },
      runnerMode: dispatch.mode,
    };
  }

  return {
    ok: true,
    status: 201,
    scan,
    runnerMode: dispatch.mode,
    quota: { used24h: used24h + 1, dailyLimit },
  };
}
