import { NextResponse } from "next/server";
import {
  getMonitoredStoreById,
  recordTelemetryEvent,
  verifyStoreIngestToken,
} from "@/lib/data";
import { checkRateLimit, getClientIp } from "@/lib/security";

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type",
};

export async function OPTIONS() {
  return new NextResponse(null, { status: 204, headers: CORS_HEADERS });
}

/**
 * POST /api/telemetry/collect
 * Lightweight zero-PII Purchase telemetry receiver invoked from a merchant's
 * Shopify Customer Events (`checkout_completed`) Custom Pixel or checkout verifier.
 */
export async function POST(req: Request) {
  const ip = getClientIp(req);
  const rl = checkRateLimit(`telemetry:collect:${ip}`, 120, 60 * 1000);
  if (!rl.allowed) {
    return NextResponse.json(
      { error: "Too many telemetry requests." },
      { status: 429, headers: { ...CORS_HEADERS, "Retry-After": String(rl.retryAfterSeconds) } }
    );
  }

  try {
    const rawText = await req.text();
    if (rawText.length > 32_768) {
      return NextResponse.json(
        { error: "Payload too large." },
        { status: 413, headers: CORS_HEADERS }
      );
    }
    const body = JSON.parse(rawText || "{}") as Record<string, unknown>;

    const url = new URL(req.url);
    const storeId = String(body.storeId || url.searchParams.get("storeId") || "").trim();
    const token = String(body.token || url.searchParams.get("token") || "").trim();

    if (!storeId || !token || !verifyStoreIngestToken(storeId, token)) {
      return NextResponse.json(
        { error: "Invalid store ingest credentials." },
        { status: 401, headers: CORS_HEADERS }
      );
    }

    const store = await getMonitoredStoreById(storeId);
    if (!store) {
      return NextResponse.json(
        { error: "Monitored store not found." },
        { status: 404, headers: CORS_HEADERS }
      );
    }

    const res = await recordTelemetryEvent({
      storeId: store.id,
      userId: store.user_id,
      eventKind: "checkout_pixel",
      orderRef: String(body.orderRef || body.orderId || body.transactionId || ""),
      valueAmount: Number(body.value ?? 0),
      currency: String(body.currency || "USD"),
      hasGa4Purchase: Boolean(body.hasGa4Purchase),
      hasMetaPurchase: Boolean(body.hasMetaPurchase),
      hasMetaEventId: Boolean(body.hasMetaEventId),
    });

    if (!res.ok) {
      return NextResponse.json(
        { error: res.error || "Unable to record checkout telemetry.", tableReady: res.tableReady },
        { status: res.tableReady ? 400 : 503, headers: CORS_HEADERS }
      );
    }

    return NextResponse.json({ ok: true }, { status: 201, headers: CORS_HEADERS });
  } catch {
    return NextResponse.json(
      { error: "Invalid telemetry JSON payload." },
      { status: 400, headers: CORS_HEADERS }
    );
  }
}
