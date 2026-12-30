import { NextResponse } from "next/server";
import {
  canAccessBaselineForRetest,
  canAccessScanReport,
  getCurrentUser,
  getScanRecord,
  toPublicScanDto,
} from "@/lib/data";
import { compareRetestAgainstBaseline } from "@/lib/diagnostics";

export async function GET(
  req: Request,
  context: { params: Promise<{ id: string }> }
) {
  const { id } = await context.params;
  const url = new URL(req.url);
  const isCompact = url.searchParams.get("compact") === "1";
  const shareToken = url.searchParams.get("share") || null;

  const [scan, user] = await Promise.all([
    getScanRecord(id),
    getCurrentUser().catch(() => null),
  ]);
  if (!scan) {
    return NextResponse.json({ error: "Audit report not found." }, { status: 404 });
  }
  if (!canAccessScanReport(scan, user?.id, shareToken)) {
    return NextResponse.json(
      { error: "This report is private. Sign in as the owner or request a share link." },
      { status: 403, headers: { "Cache-Control": "private, no-store" } }
    );
  }

  if (isCompact) {
    return NextResponse.json(
      {
        id: scan.id,
        status: scan.status,
        hasProof: Boolean(scan.proof_png_url),
        proofStatus: scan.summary?.proofStatus || (scan.proof_png_url ? "attached" : "pending"),
        proofError: scan.summary?.proofError || null,
        proofPngUrl: scan.proof_png_url ? `/api/proofs/${scan.id}` : null,
        completedAt: scan.completed_at || null,
      },
      { headers: { "Cache-Control": "no-store" } }
    );
  }

  const rawBaseline = scan.retest_of_scan_id
    ? await getScanRecord(scan.retest_of_scan_id)
    : null;
  const baselineScan =
    rawBaseline &&
    canAccessBaselineForRetest(scan, rawBaseline, user?.id, shareToken)
      ? rawBaseline
      : null;
  const retestComparison =
    baselineScan && scan.status === "completed"
      ? compareRetestAgainstBaseline(baselineScan, scan)
      : null;

  return NextResponse.json({
    scan: toPublicScanDto(scan, user?.id),
    baselineScan: baselineScan ? toPublicScanDto(baselineScan, user?.id) : null,
    retestComparison,
  });
}
