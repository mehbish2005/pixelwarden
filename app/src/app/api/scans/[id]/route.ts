import { NextResponse } from "next/server";
import { getCurrentUser, getScanRecord, toPublicScanDto } from "@/lib/data";
import { compareRetestAgainstBaseline } from "@/lib/diagnostics";

export async function GET(
  _req: Request,
  context: { params: Promise<{ id: string }> }
) {
  const { id } = await context.params;
  const [scan, user] = await Promise.all([getScanRecord(id), getCurrentUser()]);
  if (!scan) {
    return NextResponse.json({ error: "Audit report not found." }, { status: 404 });
  }

  const baselineScan = scan.retest_of_scan_id
    ? await getScanRecord(scan.retest_of_scan_id)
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
