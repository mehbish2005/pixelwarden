import crypto from "node:crypto";
import { NextResponse } from "next/server";
import { getMonitoredStoreById, getScanRecord } from "@/lib/data";

/**
 * Signed Worker Job Hydrator:
 * Allows GitHub Actions / remote scanner workers to resolve the full private targetUrl
 * and pinnedProductUrl using an opaque `scanId` over HMAC-authenticated HTTPS, so
 * draft Shopify preview tokens and private URLs never appear in public workflow inputs.
 */
export async function POST(req: Request) {
  const secret = process.env.SCANNER_WEBHOOK_SECRET;
  if (!secret) {
    return NextResponse.json(
      { error: "SCANNER_WEBHOOK_SECRET not configured." },
      { status: 500 }
    );
  }

  const rawBody = await req.text();
  const signature = req.headers.get("x-pixelwarden-signature") || "";
  const expected = crypto
    .createHmac("sha256", secret)
    .update(rawBody)
    .digest("hex");

  const sigBuf = Buffer.from(signature);
  const expBuf = Buffer.from(expected);
  if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) {
    return NextResponse.json({ error: "Invalid worker signature." }, { status: 401 });
  }

  let body: { scanId?: string };
  try {
    body = JSON.parse(rawBody);
  } catch {
    return NextResponse.json({ error: "Invalid JSON." }, { status: 400 });
  }

  const scanId = String(body.scanId || "").trim();
  if (!scanId) {
    return NextResponse.json({ error: "Missing scanId." }, { status: 400 });
  }

  const scan = await getScanRecord(scanId);
  if (!scan) {
    return NextResponse.json({ error: "Scan not found." }, { status: 404 });
  }

  const store = scan.store_id ? await getMonitoredStoreById(scan.store_id) : null;
  return NextResponse.json({
    ok: true,
    scanId: scan.id,
    domain: scan.domain,
    storeId: scan.store_id || null,
    targetUrl: scan.summary?.targetUrl || "",
    pinnedProductUrl: store?.pinned_product_url || "",
  });
}
