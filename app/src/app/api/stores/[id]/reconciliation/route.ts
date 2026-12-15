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

  const customPixelSnippet = `// PixelWarden Checkout Purchase Reconciliation Pixel (Zero PII)
// Shopify Admin -> Settings -> Customer events -> Add custom pixel
analytics.subscribe("checkout_completed", (event) => {
  const co = event?.data?.checkout || {};
  const ord = co.order || {};
  const orderRef = String(ord.id || co.token || "").split("/").pop();
  if (!orderRef) return;
  const dl = typeof window !== "undefined" && Array.isArray(window.dataLayer) ? window.dataLayer : [];
  const hasGa4Purchase = dl.some((e) => e && (e.event === "purchase" || e[1] === "purchase"));
  const hasMetaPurchase = typeof window !== "undefined" && typeof window.fbq === "function";
  const hasMetaEventId = dl.some((e) => Boolean(e && (e.event_id || e.eventID)));
  fetch("${collectUrl}", {
    method: "POST",
    keepalive: true,
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      storeId: "${stats.storeId}",
      token: "${stats.ingestToken}",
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
