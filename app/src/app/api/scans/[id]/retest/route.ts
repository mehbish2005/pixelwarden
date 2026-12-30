import { NextResponse } from "next/server";
import {
  canAccessScanReport,
  createReportShareToken,
  getCurrentUser,
  getMonitoredStoreById,
  getScanRecord,
  isScanPrivateReport,
  toPublicScanDto,
} from "@/lib/data";
import { enqueueLiveScan } from "@/lib/scan-enqueue";
import { getClientIp } from "@/lib/security";

/**
 * POST /api/scans/[id]/retest
 * Routes through the central `enqueueLiveScan` service so burst limits, 24h quotas,
 * SSRF validation, store ownership, pinned SKU inheritance, and in-flight locks are
 * enforced identically across every scan entrypoint.
 */
export async function POST(
  req: Request,
  context: { params: Promise<{ id: string }> }
) {
  try {
    const { id } = await context.params;
    const original = await getScanRecord(id);
    if (!original) {
      return NextResponse.json({ error: "Original audit report not found." }, { status: 404 });
    }
    if (original.id.startsWith("sample-")) {
      return NextResponse.json(
        { error: "Sample reports cannot be retested. Enter your own store domain on the homepage." },
        { status: 400 }
      );
    }

    const user = await getCurrentUser().catch(() => null);
    const ip = getClientIp(req);
    const reqUrl = new URL(req.url);
    const shareToken = reqUrl.searchParams.get("share") || null;

    if (!canAccessScanReport(original, user?.id, shareToken)) {
      return NextResponse.json(
        { error: "This report is private. Sign in as the report owner or use an authorized share link." },
        { status: 403 }
      );
    }

    // Optional fresh preview targetUrl override from caller body (e.g. when a 48h Shopify preview expired)
    let overrideTargetUrl = "";
    try {
      const body = await req.json();
      if (body && typeof body.targetUrl === "string" && body.targetUrl.trim()) {
        overrideTargetUrl = body.targetUrl.trim();
      }
    } catch {
      // Empty POST body is normal for 1-click Retest
    }

    // Shopify visitor preview links expire after 48 hours -> ask for a fresh preview link instead of silently testing live!
    const SHOPIFY_PREVIEW_TTL_MS = 48 * 60 * 60 * 1000;
    const originalAgeMs = Date.now() - Date.parse(original.created_at);
    if (
      original.summary?.isPreviewUrl &&
      !overrideTargetUrl &&
      Number.isFinite(originalAgeMs) &&
      originalAgeMs > SHOPIFY_PREVIEW_TTL_MS
    ) {
      return NextResponse.json(
        {
          error:
            "This Shopify visitor preview link is older than 48 hours and has expired. Paste a fresh preview URL from Shopify Admin to run a comparable Fix Receipt retest.",
          code: "PREVIEW_LINK_EXPIRED",
        },
        { status: 400 }
      );
    }

    // Attach monitored store only if caller owns it AND has an active paid plan
    let linkedStoreId: string | null = null;
    if (original.store_id && user && user.plan_status === "active" && user.plan_tier !== "free") {
      const store = await getMonitoredStoreById(original.store_id);
      if (store && store.user_id === user.id) {
        linkedStoreId = store.id;
      }
    }

    const rootIncidentId = original.retest_of_scan_id || original.id;
    const hasReportedIssue =
      original.bug_count > 0 || (Array.isArray(original.bugs) && original.bugs.length > 0);
    // Preserve exact product path & Shopify `?preview_theme_id=...` parameters across 1-click Retests!
    const preservedTargetInput =
      overrideTargetUrl || original.summary?.targetUrl || original.domain;
    // CRITICAL PRIVACY & OWNERSHIP LIFECYCLE:
    // - A retest launched from ANY private report inherits privacy AND preserves the original
    //   workspace owner (`original.user_id`) — even when a DIFFERENT signed-in client launches
    //   the retest from a shared link! The launcher is tracked separately in `triggeredByUserId`.
    const inheritPrivate = isScanPrivateReport(original);
    const preservedOwnerId = original.user_id || null;

    const outcome = await enqueueLiveScan({
      user,
      ip,
      domainInput: preservedTargetInput,
      storeId: linkedStoreId,
      isPrivate: inheritPrivate,
      ownerUserId: preservedOwnerId,
      triggeredByUserId: user?.id || null,
      pinnedProductUrl: overrideTargetUrl ? null : original.summary?.productUrl || null,
      retestOfScanId: rootIncidentId,
      allowReservedFixRetest: hasReportedIssue,
    });

    const safeOutcomeScan = outcome.scan
      ? toPublicScanDto(outcome.scan, user?.id)
      : undefined;

    if (!outcome.ok) {
      const headers: Record<string, string> = {};
      if (outcome.retryAfterSeconds) {
        headers["Retry-After"] = String(outcome.retryAfterSeconds);
      }
      return NextResponse.json(
        {
          error: outcome.error,
          code: outcome.code,
          scan: safeOutcomeScan,
        },
        { status: outcome.status, headers }
      );
    }

    return NextResponse.json(
      {
        scan: safeOutcomeScan,
        baselineScanId: rootIncidentId,
        shareToken:
          inheritPrivate && outcome.scan
            ? createReportShareToken(outcome.scan.id)
            : null,
        runnerMode: outcome.runnerMode,
      },
      { status: 201 }
    );
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Could not launch verification retest." },
      { status: 500 }
    );
  }
}
