import { NextResponse } from "next/server";
import {
  createReportShareToken,
  getCurrentUser,
  getScanRecord,
  isScanPrivateReport,
} from "@/lib/data";

/**
 * Owner-only endpoint to mint a read-only shareable link for a private report
 * (grants signed-out access to the Report page, Proof PNG, and Fix Receipt).
 */
export async function POST(
  _req: Request,
  ctx: { params: Promise<{ id: string }> }
) {
  const { id } = await ctx.params;
  const [scan, user] = await Promise.all([getScanRecord(id), getCurrentUser()]);
  if (!scan) {
    return NextResponse.json({ error: "Report not found." }, { status: 404 });
  }

  const isPrivate = isScanPrivateReport(scan);
  if (!isPrivate) {
    return NextResponse.json({
      ok: true,
      isPrivate: false,
      shareToken: null,
      sharePath: `/report/${scan.id}`,
    });
  }

  if (!user || !scan.user_id || scan.user_id !== user.id) {
    return NextResponse.json(
      { error: "Only the report owner can generate a share link for a private report." },
      { status: 403 }
    );
  }

  const shareToken = createReportShareToken(scan.id);
  return NextResponse.json({
    ok: true,
    isPrivate: true,
    shareToken,
    sharePath: `/report/${scan.id}?share=${encodeURIComponent(shareToken)}`,
  });
}
