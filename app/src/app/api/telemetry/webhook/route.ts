import { NextResponse } from "next/server";
import {
  getMonitoredStoreById,
  recordTelemetryEvent,
  verifyStoreIngestToken,
} from "@/lib/data";
import { checkRateLimit, getClientIp } from "@/lib/security";

/**
 * POST /api/telemetry/webhook?storeId=...&token=...
 * Server-side Shopify `orders/create` webhook endpoint for Purchase Order-vs-Pixel reconciliation.
 * Extracts strictly non-PII order ID, total value, and currency — shopper PII is never read or stored.
 */
export async function POST(req: Request) {
  const ip = getClientIp(req);
  const rl = checkRateLimit(`telemetry:webhook:${ip}`, 180, 60 * 1000);
  if (!rl.allowed) {
    return NextResponse.json(
      { error: "Too many webhook requests." },
      { status: 429, headers: { "Retry-After": String(rl.retryAfterSeconds) } }
    );
  }

  try {
    const url = new URL(req.url);
    const storeId = String(url.searchParams.get("storeId") || "").trim();
    const token = String(url.searchParams.get("token") || "").trim();

    if (!storeId || !token || !verifyStoreIngestToken(storeId, token)) {
      return NextResponse.json({ error: "Unauthorized webhook token." }, { status: 401 });
    }

    const store = await getMonitoredStoreById(storeId);
    if (!store) {
      return NextResponse.json({ error: "Monitored store not found." }, { status: 404 });
    }

    const rawText = await req.text();
    if (rawText.length > 262_144) {
      return NextResponse.json({ error: "Webhook payload too large." }, { status: 413 });
    }
    const body = JSON.parse(rawText || "{}") as Record<string, unknown>;
    // Use canonical numeric Shopify Order ID (`body.id`) so orders/create webhook joins 1:1 with checkout_completed pixel (`checkout.order.id`)
    const rawOrderId = body.id ?? body.order_id ?? body.order_number ?? body.name ?? "";
    const orderRef = String(rawOrderId)
      .trim()
      .replace(/^gid:\/\/shopify\/Order\//i, "")
      .replace(/^#/, "");
    const valueAmount = Number(
      body.current_total_price ?? body.total_price ?? body.subtotal_price ?? 0
    );
    const currency = String(body.currency || body.presentment_currency || "USD");

    const metaServerEventId =
      typeof body.metaServerEventId === "string"
        ? body.metaServerEventId.trim().slice(0, 128)
        : typeof body.capi_event_id === "string"
          ? body.capi_event_id.trim().slice(0, 128)
          : null;

    const res = await recordTelemetryEvent({
      storeId: store.id,
      userId: store.user_id,
      eventKind: "shopify_order",
      orderRef,
      valueAmount,
      currency,
      metaServerEventId,
    });

    if (!res.ok) {
      return NextResponse.json(
        { error: res.error || "Unable to record order telemetry.", tableReady: res.tableReady },
        { status: res.tableReady ? 400 : 503 }
      );
    }

    return NextResponse.json({ ok: true }, { status: 201 });
  } catch {
    return NextResponse.json({ error: "Invalid webhook JSON payload." }, { status: 400 });
  }
}
