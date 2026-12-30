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
// - Matches the EXACT canonical Shopify Order ID
// - Separates confirmed HTTP 2xx accepted delivery from opaque observed requests & REJECTS HTTP 4xx/5xx failures
// - Observes late-arriving GA4 & Meta Purchase hits for up to 5 seconds after checkout_completed
// - NEVER claims Meta CAPI deduplication without a matching server-side event_id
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

  const state = {
    ga4DeliveryStatus: "not_observed",
    metaDeliveryStatus: "not_observed",
    metaBrowserEventId: "",
  };

  const classifyResponse = (entry) => {
    const code = entry && typeof entry.responseStatus === "number" ? entry.responseStatus : null;
    if (code !== null && code >= 400) return "failed";
    if (code !== null && code >= 200 && code < 300) return "accepted";
    return "observed";
  };

  const rank = { not_observed: 0, failed: 1, observed: 2, accepted: 3 };
  const upgrade = (cur, next) => (rank[next] > rank[cur] ? next : cur);

  const inspectEntry = (r) => {
    const rawUrl = String(r && r.name ? r.name : "");
    if (!rawUrl) return false;
    let changed = false;
    try {
      const u = new URL(rawUrl);
      const p = u.pathname.toLowerCase();
      // 1. GA4 destination purchase hit matched to THIS exact orderRef
      if (
        (u.hostname.includes("google-analytics.com") || p.includes("/g/collect") || p === "/g/c") &&
        u.searchParams.get("en") === "purchase"
      ) {
        const tx = normId(
          u.searchParams.get("ep.transaction_id") ||
            u.searchParams.get("ti") ||
            u.searchParams.get("ep.order_id")
        );
        if (tx && tx === orderRef) {
          const next = upgrade(state.ga4DeliveryStatus, classifyResponse(r));
          if (next !== state.ga4DeliveryStatus) {
            state.ga4DeliveryStatus = next;
            changed = true;
          }
        }
      }
      // 2. Meta Pixel destination Purchase hit matched to THIS exact orderRef
      if (
        u.hostname.includes("facebook.com") &&
        p.includes("/tr") &&
        u.searchParams.get("ev") === "Purchase"
      ) {
        const metaOrd = normId(
          u.searchParams.get("cd[order_id]") ||
            u.searchParams.get("order_id") ||
            u.searchParams.get("cd[transaction_id]")
        );
        if (metaOrd && metaOrd === orderRef) {
          const st = classifyResponse(r);
          const next = upgrade(state.metaDeliveryStatus, st);
          if (next !== state.metaDeliveryStatus) {
            state.metaDeliveryStatus = next;
            changed = true;
          }
          if (st === "accepted") {
            const eid = String(u.searchParams.get("eid") || "").trim();
            if (eid && eid !== state.metaBrowserEventId) {
              state.metaBrowserEventId = eid;
              changed = true;
            }
          }
        }
      }
    } catch {}
    return changed;
  };

  let lastSentKey = "";
  const flushTelemetry = (force = false) => {
    const key = [state.ga4DeliveryStatus, state.metaDeliveryStatus, state.metaBrowserEventId].join("|");
    if (!force && key === lastSentKey) return;
    lastSentKey = key;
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
        ga4DeliveryStatus: state.ga4DeliveryStatus,
        metaDeliveryStatus: state.metaDeliveryStatus,
        ga4Observed: state.ga4DeliveryStatus === "observed" || state.ga4DeliveryStatus === "accepted",
        metaObserved: state.metaDeliveryStatus === "observed" || state.metaDeliveryStatus === "accepted",
        hasGa4Purchase: state.ga4DeliveryStatus === "accepted",
        hasMetaPurchase: state.metaDeliveryStatus === "accepted",
        metaBrowserEventId: state.metaDeliveryStatus === "accepted" ? state.metaBrowserEventId || null : null,
      }),
    }).catch(() => {});
  };

  // Immediate scan of already-buffered resources + initial order receipt
  if (typeof performance !== "undefined" && typeof performance.getEntriesByType === "function") {
    for (const r of performance.getEntriesByType("resource")) inspectEntry(r);
  }
  flushTelemetry(true);

  // Observe late-arriving GA4 / Meta Purchase hits for up to 5 seconds after checkout_completed!
  let observer = null;
  if (typeof PerformanceObserver !== "undefined") {
    try {
      observer = new PerformanceObserver((list) => {
        let updated = false;
        for (const entry of list.getEntries()) {
          if (inspectEntry(entry)) updated = true;
        }
        if (updated) flushTelemetry(false);
      });
      observer.observe({ type: "resource", buffered: true });
    } catch {}
  }

  // Fallback sweep for environments without PerformanceObserver, then clean disconnect at 5s
  setTimeout(() => {
    if (typeof performance !== "undefined" && typeof performance.getEntriesByType === "function") {
      let updated = false;
      for (const r of performance.getEntriesByType("resource")) {
        if (inspectEntry(r)) updated = true;
      }
      if (updated) flushTelemetry(false);
    }
  }, 1500);
  setTimeout(() => {
    if (typeof performance !== "undefined" && typeof performance.getEntriesByType === "function") {
      let updated = false;
      for (const r of performance.getEntriesByType("resource")) {
        if (inspectEntry(r)) updated = true;
      }
      if (updated) flushTelemetry(false);
    }
    if (observer) {
      try { observer.disconnect(); } catch {}
    }
  }, 5000);
});`;

  return NextResponse.json({
    ...stats,
    webhookUrl,
    customPixelSnippet,
  });
}
