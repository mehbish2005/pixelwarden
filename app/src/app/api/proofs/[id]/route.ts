import fs from "node:fs";
import path from "node:path";
import { NextResponse } from "next/server";
import {
  canAccessScanReport,
  downloadPrivateProofPng,
  getCurrentUser,
  getScanRecord,
  isScanPrivateReport,
  migrateLegacyPrivateProofPng,
} from "@/lib/data";

const PROOFS_DIR = path.resolve(process.cwd(), ".data/proofs");

/**
 * Same-origin Proof Card PNG endpoint enforcing the exact same access control as `/report/[id]`
 * and `/api/scans/[id]`:
 * - Private monitored & draft preview proofs require the authenticated owner OR a valid `?share=` token
 * - Returns `Cache-Control: private, no-store` for private proofs (never CDN-cached)
 * - Serves private proofs from private Supabase Storage (`private:<bucket>/<path>`) via service role
 * - Supports both inline preview and forced attachment download (`?download=1`)
 */
export async function GET(
  req: Request,
  context: { params: Promise<{ id: string }> }
) {
  const { id } = await context.params;
  const cleanId = id.replace(/\.png$/i, "");
  if (!/^[a-zA-Z0-9_-]{4,48}$/.test(cleanId)) {
    return NextResponse.json({ error: "Invalid proof card ID." }, { status: 400 });
  }

  const url = new URL(req.url);
  const asDownload = url.searchParams.get("download") === "1";
  const shareToken = url.searchParams.get("share");

  const [scan, user] = await Promise.all([
    getScanRecord(cleanId).catch(() => null),
    getCurrentUser().catch(() => null),
  ]);

  if (!scan) {
    return NextResponse.json({ error: "Proof card not found." }, { status: 404 });
  }

  if (!canAccessScanReport(scan, user?.id, shareToken)) {
    return NextResponse.json(
      { error: "This proof card belongs to a private report. Sign in or provide a valid share link." },
      { status: 403, headers: { "Cache-Control": "private, no-store" } }
    );
  }

  const isPrivate = isScanPrivateReport(scan);
  const safeDomain = (scan.domain || cleanId).replace(/[^a-zA-Z0-9.-]+/g, "_");
  const filename = `${safeDomain}_pixelwarden_proof.png`;

  const buildHeaders = (): Record<string, string> => {
    const headers: Record<string, string> = {
      "Content-Type": "image/png",
      "Cache-Control": isPrivate ? "private, no-store" : "public, max-age=86400",
      "X-Content-Type-Options": "nosniff",
    };
    if (isPrivate) {
      headers["Vary"] = "Cookie";
    }
    if (asDownload) {
      headers["Content-Disposition"] = `attachment; filename="${filename}"`;
    }
    return headers;
  };

  // 1. Local disk proof (dev/preview mode — strictly gated by canAccessScanReport above)
  const filePath = path.join(PROOFS_DIR, `${cleanId}.png`);
  if (filePath.startsWith(PROOFS_DIR) && fs.existsSync(filePath)) {
    const buf = fs.readFileSync(filePath);
    return new NextResponse(buf, { status: 200, headers: buildHeaders() });
  }

  let remoteUrl = scan.proof_png_url?.trim();
  if (!remoteUrl) {
    return NextResponse.json({ error: "Proof card not found." }, { status: 404 });
  }

  // Opportunistically migrate any legacy private proof still sitting in public storage
  // OR retry deleting a leftover public object whose prior deletion failed!
  if (
    isPrivate &&
    ((!remoteUrl.startsWith("private:") && /^https:\/\//i.test(remoteUrl)) ||
      Boolean(scan.summary?.pendingPublicProofCleanup))
  ) {
    const mig = await migrateLegacyPrivateProofPng(scan).catch(() => ({
      migrated: false,
      publicDeleted: false,
      pendingCleanup: scan.summary?.pendingPublicProofCleanup || null,
      locator: remoteUrl,
    }));
    if (mig.locator) remoteUrl = mig.locator;
  }

  // 2. Private Supabase Storage proof (`private:<bucket>/<path>`)
  if (remoteUrl.startsWith("private:")) {
    try {
      const privateBuf = await downloadPrivateProofPng(remoteUrl);
      if (privateBuf) {
        return new NextResponse(new Uint8Array(privateBuf), {
          status: 200,
          headers: buildHeaders(),
        });
      }
    } catch {
      // Fall through to 404
    }
    return NextResponse.json({ error: "Proof card not found." }, { status: 404 });
  }

  // 3. Public/legacy Supabase Storage proof (proxied same-origin for strict Content-Disposition download)
  const configuredSupa = process.env.NEXT_PUBLIC_SUPABASE_URL?.trim().replace(/\/+$/, "");
  if (
    /^https:\/\//i.test(remoteUrl) &&
    (!configuredSupa || remoteUrl.startsWith(configuredSupa))
  ) {
    try {
      const upstream = await fetch(remoteUrl, { cache: "no-store" });
      if (upstream.ok) {
        const arrayBuf = await upstream.arrayBuffer();
        return new NextResponse(Buffer.from(arrayBuf), {
          status: 200,
          headers: buildHeaders(),
        });
      }
    } catch {
      // Fall through to 404
    }
  }

  return NextResponse.json({ error: "Proof card not found." }, { status: 404 });
}
