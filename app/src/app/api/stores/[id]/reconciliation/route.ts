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
// Matches the EXACT canonical Shopify Order ID and verifies destination-level
// GA4 / Meta Purchase hits — NEVER infers destination delivery from dataLayer alone
// and NEVER claims Meta CAPI deduplication without a matching server-side event_id.
analytics.subscribe("checkout_completed", (event) => {
  const co = event?.data?.checkout || {};
  const ord = co.order || {};
  const normId = (v) =>
    String(v || "")
      .trim()
      .replace(/^gid:\\/\\/shopify\\/Order\\//i, "")
      .replace(/^#/, "")
      .split("/")
      .pop();
  const orderRef = normId(ord.id);
  if (!orderRef) return;

  // Inspect actual destination requests in the browser performance timeline (order-matched!)
  const resources =
    typeof performance !== "undefined" && typeof performance.getEntriesByType === "function"
      ? performance.getEntriesByType("resource")
      : [];

  let hasGa4Purchase = false;
  let hasMetaPurchase = false;
  let metaBrowserEventId = "";

  for (const r of resources) {
    const rawUrl = String(r && r.name ? r.name : "");
    if (!rawUrl) continue;
    try {
      const u = new URL(rawUrl);
      const path = u.pathname.toLowerCase();
      // 1. GA4 destination purchase hit matched to THIS exact orderRef
      if (
        (u.hostname.includes("google-analytics.com") ||
          path.includes("/g/collect") ||
          path === "/g/c") &&
        u.searchParams.get("en") === "purchase"
      ) {
        const tx = normId(
          u.searchParams.get("ep.transaction_id") ||
            u.searchParams.get("ti") ||
            u.searchParams.get("ep.order_id")
        );
        if (tx && tx === orderRef) {
          hasGa4Purchase = true;
        }
      }
      // 2. Meta Pixel destination Purchase hit matched to THIS exact orderRef
      if (
        u.hostname.includes("facebook.com") &&
        path.includes("/tr") &&
        u.searchParams.get("ev") === "Purchase"
      ) {
        const metaOrd = normId(
          u.searchParams.get("cd[order_id]") ||
            u.searchParams.get("order_id") ||
            u.searchParams.get("cd[transaction_id]")
        );
        if (metaOrd && metaOrd === orderRef) {
          hasMetaPurchase = true;
          const eid = String(u.searchParams.get("eid") || "").trim();
          if (eid) metaBrowserEventId = eid;
        }
      }
    } catch {}
  }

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
      metaBrowserEventId: metaBrowserEventId || null,
    }),
  }).catch(() => {});
});`;

  return NextResponse.json({
    ...stats,
    webhookUrl,
    customPixelSnippet,
  });
}
