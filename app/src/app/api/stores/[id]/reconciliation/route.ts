import { NextResponse } from "next/server";
import { getCurrentUser, getStorePurchaseReconciliation } from "@/lib/data";

/**
 * GET /api/stores/[id]/reconciliation
 * Returns 7-day Shopify Order vs. Checkout Sandbox Purchase match statistics plus
 * ready-to-paste Customer Events Custom Pixel code and orders/create webhook URL.
 */
export async function GET(
  req: Request,
  context: { params: Promise<{ id: string }> }
) {
  const user = await getCurrentUser();
  if (!user) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const { id } = await context.params;
  const stats = await getStorePurchaseReconciliation(user.id, id);
  if (!stats) {
    return NextResponse.json({ error: "Store not found." }, { status: 404 });
  }

  const origin =
    process.env.NEXT_PUBLIC_APP_URL?.replace(/\/+$/, "") ||
    new URL(req.url).origin;

  const webhookUrl = `${origin}/api/telemetry/webhook?storeId=${encodeURIComponent(
    stats.storeId
  )}&token=${encodeURIComponent(stats.ingestToken)}`;

  const collectUrl = `${origin}/api/telemetry/collect`;

  const customPixelSnippet = `// PixelWarden Checkout Reconciliation Listener (Zero PII)
// Shopify Admin -> Settings -> Customer events -> Add custom pixel
// Records Shopify checkout_completed on the canonical numeric Shopify Order ID
// so it matches your orders/create webhook 1:1 without overstating pixel delivery.
analytics.subscribe("checkout_completed", (event) => {
  const co = event?.data?.checkout || {};
  const ord = co.order || {};
  const rawOrderId = String(ord.id || "").trim();
  const orderRef = rawOrderId.replace(/^gid:\\/\\/shopify\\/Order\\//i, "").split("/").pop();
  if (!orderRef) return;

  // Strictly inspect purchase-specific dataLayer entries only (never infer from generic fbq or unrelated event IDs)
  const dl = typeof window !== "undefined" && Array.isArray(window.dataLayer) ? window.dataLayer : [];
  const purchaseEntries = dl.filter(
    (e) => e && typeof e === "object" && (e.event === "purchase" || (e[0] === "event" && e[1] === "purchase"))
  );
  const hasGa4Purchase = purchaseEntries.length > 0;
  const metaPurchaseEntries = dl.filter(
    (e) => e && typeof e === "object" && (e.event === "meta_purchase" || e.event === "Purchase")
  );
  const hasMetaPurchase = metaPurchaseEntries.length > 0;
  const hasMetaEventId = [...metaPurchaseEntries, ...purchaseEntries].some((e) => {
    const payload = e[2] && typeof e[2] === "object" ? e[2] : e;
    return Boolean(payload && (payload.event_id || payload.eventID));
  });

  fetch("${collectUrl}", {
    method: "POST",
    keepalive: true,
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      storeId: "${stats.storeId}",
      token: "${stats.ingestToken}",
      eventSource: "shopify_checkout_completed",
      orderRef,
      value: Number(co.totalPrice?.amount || 0),
      currency: String(co.currencyCode || co.totalPrice?.currencyCode || "USD"),
      hasGa4Purchase,
      hasMetaPurchase,
      hasMetaEventId,
    }),
  }).catch(() => {});
});`;

  return NextResponse.json({
    ...stats,
    webhookUrl,
    customPixelSnippet,
  });
}
