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

    const orderRef = String(body.orderRef || body.orderId || body.transactionId || "")
      .trim()
      .replace(/^gid:\/\/shopify\/Order\//i, "")
      .replace(/^#/, "");
    // Enforce order match if the caller also passed an observed event transaction/order ID
    const observedOrderRef = body.eventOrderRef
      ? String(body.eventOrderRef)
          .trim()
          .replace(/^gid:\/\/shopify\/Order\//i, "")
          .replace(/^#/, "")
      : "";
    const orderMatches = !observedOrderRef || observedOrderRef === orderRef;

    const ga4DeliveryStatus = String(body.ga4DeliveryStatus || "").toLowerCase();
    const metaDeliveryStatus = String(body.metaDeliveryStatus || "").toLowerCase();
    // Separate observed/failed requests from accepted 2xx delivery:
    // NEVER count `failed` (HTTP 4xx/5xx) or opaque `observed` requests as confirmed accepted purchases!
    const ga4Accepted =
      orderMatches &&
      (ga4DeliveryStatus
        ? ga4DeliveryStatus === "accepted"
        : Boolean(body.hasGa4Purchase));
    const metaAccepted =
      orderMatches &&
      (metaDeliveryStatus
        ? metaDeliveryStatus === "accepted"
        : Boolean(body.hasMetaPurchase));

    const metaBrowserEventId =
      orderMatches &&
      (!metaDeliveryStatus || metaDeliveryStatus === "accepted") &&
      typeof body.metaBrowserEventId === "string"
        ? body.metaBrowserEventId.trim().slice(0, 128)
        : null;
    const metaServerEventId =
      orderMatches && typeof body.metaServerEventId === "string"
        ? body.metaServerEventId.trim().slice(0, 128)
        : null;

    // Never count browser-only event_id as verified Meta CAPI deduplication!
    // Deduplication is verified ONLY when both browser and server event IDs are observed and match.
    const res = await recordTelemetryEvent({
      storeId: store.id,
      userId: store.user_id,
      eventKind: "checkout_pixel",
      orderRef,
      valueAmount: Number(body.value ?? 0),
      currency: String(body.currency || "USD"),
      hasGa4Purchase: ga4Accepted,
      hasMetaPurchase: metaAccepted,
      hasMetaEventId: Boolean(
        metaBrowserEventId && metaServerEventId && metaBrowserEventId === metaServerEventId
      ),
      metaBrowserEventId,
      metaServerEventId,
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
