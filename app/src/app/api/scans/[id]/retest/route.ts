import { NextResponse } from "next/server";
import { getCurrentUser, getMonitoredStoreById, getScanRecord } from "@/lib/data";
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

    const user = await getCurrentUser();
    const ip = getClientIp(req);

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

    const outcome = await enqueueLiveScan({
      user,
      ip,
      domainInput: linkedStoreId ? null : original.domain,
      storeId: linkedStoreId,
      retestOfScanId: rootIncidentId,
      allowReservedFixRetest: hasReportedIssue,
    });

    if (!outcome.ok) {
      const headers: Record<string, string> = {};
      if (outcome.retryAfterSeconds) {
        headers["Retry-After"] = String(outcome.retryAfterSeconds);
      }
      return NextResponse.json(
        {
          error: outcome.error,
          code: outcome.code,
          scan: outcome.scan,
        },
        { status: outcome.status, headers }
      );
    }

    return NextResponse.json(
      {
        scan: outcome.scan,
        baselineScanId: rootIncidentId,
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
