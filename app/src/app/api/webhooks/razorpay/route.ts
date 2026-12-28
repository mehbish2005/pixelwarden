import crypto from "node:crypto";
import { NextResponse } from "next/server";
import {
  applyPlanUpgrade,
  claimBillingWebhookEvent,
  getBillingCheckout,
  releaseBillingWebhookClaim,
  updateBillingEntitlementStatus,
} from "@/lib/data";
import { sendTransactionalEmail } from "@/lib/mailer";
import { normalizePlanTier, PLAN_LIMITS, type PlanTier } from "@/lib/types";

/**
 * Production Razorpay Webhook Handler (Hardened):
 * - Constant-time HMAC-SHA256 verification via `x-razorpay-signature`
 * - Merges notes across payment_link, subscription & payment entities
 * - Binds to server-owned `billing_checkouts` when present
 * - Strictly validates currency === "USD" and amount >= exact plan price (blocks 1 INR / forged tier attacks!)
 * - Transactional idempotency via `billing_events` (blocks duplicate upgrades & double commissions!)
 * - Uses provider `subscription.current_end` period when present
 * - Handles cancellations, payment failures (`past_due`), and refunds (revokes access + voids commission)
 */
export async function POST(req: Request) {
  const secret = process.env.RAZORPAY_WEBHOOK_SECRET;
  if (!secret) {
    return NextResponse.json(
      { error: "RAZORPAY_WEBHOOK_SECRET not configured." },
      { status: 500 }
    );
  }

  const rawBody = await req.text();
  const signature = req.headers.get("x-razorpay-signature") || "";
  const expected = crypto
    .createHmac("sha256", secret)
    .update(rawBody)
    .digest("hex");

  const sigBuf = Buffer.from(signature);
  const expBuf = Buffer.from(expected);
  if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) {
    return NextResponse.json({ error: "Invalid webhook signature." }, { status: 401 });
  }

  let event: Record<string, unknown>;
  try {
    event = JSON.parse(rawBody);
  } catch {
    return NextResponse.json({ error: "Invalid JSON payload." }, { status: 400 });
  }

  const eventType = String(event.event || "");
  const payload = (event.payload || {}) as Record<string, { entity?: Record<string, unknown> }>;
  const paymentEntity = payload.payment?.entity || null;
  const orderEntity = payload.order?.entity || null;
  const subEntity = payload.subscription?.entity || null;
  const linkEntity = payload.payment_link?.entity || null;
  const refundEntity = payload.refund?.entity || null;

  // Merge notes safely so subscription/order-level notes are NEVER masked by an empty payment.notes object
  const mergedNotes: Record<string, unknown> = {
    ...((linkEntity?.notes as Record<string, unknown>) || {}),
    ...((subEntity?.notes as Record<string, unknown>) || {}),
    ...((orderEntity?.notes as Record<string, unknown>) || {}),
    ...((paymentEntity?.notes as Record<string, unknown>) || {}),
  };

  // Multi-app Razorpay isolation guard: ignore foreign SaaS app events (e.g. Calio) with 200 OK
  if (mergedNotes.app && String(mergedNotes.app).trim().toLowerCase() !== "pixelwarden") {
    return NextResponse.json(
      { received: true, ignored: true, reason: "foreign_app", app: String(mergedNotes.app) },
      { status: 200 }
    );
  }

  const paymentId =
    (paymentEntity?.id ? String(paymentEntity.id) : null) ||
    (refundEntity?.payment_id ? String(refundEntity.payment_id) : null);
  const subscriptionId =
    (subEntity?.id ? String(subEntity.id) : null) ||
    (paymentEntity?.subscription_id ? String(paymentEntity.subscription_id) : null);
  const customerId =
    (subEntity?.customer_id ? String(subEntity.customer_id) : null) ||
    (paymentEntity?.customer_id ? String(paymentEntity.customer_id) : null);

  const headerEventId = req.headers.get("x-razorpay-event-id")?.trim();
  const dedupeEventId =
    headerEventId ||
    `${eventType}:${refundEntity?.id || paymentId || subscriptionId || crypto.createHash("sha256").update(rawBody).digest("hex").slice(0, 24)}`;

  // ---------------------------------------------------------------------------
  // 1. SETTLED PAID EVENTS (Upgrade / Renewal)
  // ---------------------------------------------------------------------------
  if (
    eventType === "payment.captured" ||
    eventType === "subscription.charged" ||
    eventType === "payment_link.paid"
  ) {
    const rawCurrency = String(
      paymentEntity?.currency || linkEntity?.currency || subEntity?.currency || ""
    )
      .trim()
      .toUpperCase();
    const amountCents = Number(
      paymentEntity?.amount ?? linkEntity?.amount_paid ?? linkEntity?.amount ?? 0
    );

    const checkoutId = mergedNotes.checkout_id
      ? String(mergedNotes.checkout_id).trim()
      : null;
    const checkout = checkoutId ? await getBillingCheckout(checkoutId) : null;
    if (checkoutId && !checkout) {
      return NextResponse.json(
        { error: "Unknown checkout_id in webhook notes." },
        { status: 400 }
      );
    }

    const userId =
      checkout?.user_id ||
      (mergedNotes.user_id ? String(mergedNotes.user_id).trim() : null);
    if (!userId) {
      return NextResponse.json(
        { error: "Missing bound user_id for settled payment." },
        { status: 400 }
      );
    }

    // Bind plan tier from trusted server checkout record first; otherwise notes
    const candidateTier: PlanTier = checkout
      ? checkout.plan_tier
      : normalizePlanTier(mergedNotes.plan_tier);
    if (candidateTier === "free") {
      return NextResponse.json(
        { error: "Missing or invalid paid plan_tier." },
        { status: 400 }
      );
    }

    const expectedCurrency = (checkout?.expected_currency || "USD").toUpperCase();
    const expectedAmountCents =
      checkout?.expected_amount_cents || PLAN_LIMITS[candidateTier].priceUsd * 100;

    // STRICT PRICE & CURRENCY VALIDATION: rejects 1 INR or underpaid tier tampering!
    if (rawCurrency !== expectedCurrency) {
      return NextResponse.json(
        {
          error: `Currency mismatch: expected ${expectedCurrency}, received ${rawCurrency || "unknown"}.`,
        },
        { status: 400 }
      );
    }
    if (!Number.isFinite(amountCents) || amountCents < expectedAmountCents) {
      return NextResponse.json(
        {
          error: `Insufficient payment amount for ${candidateTier}: expected >= ${expectedAmountCents} cents, received ${amountCents}.`,
        },
        { status: 400 }
      );
    }

    // Atomic transactional idempotency claim (prevents replay upgrades & double commissions!)
    const claim = await claimBillingWebhookEvent({
      eventId: dedupeEventId,
      eventType,
      paymentId: paymentId || dedupeEventId,
      userId,
      planTier: candidateTier,
      amountCents,
      currency: rawCurrency,
    });
    if (!claim.claimed) {
      return NextResponse.json({ received: true, duplicate: true });
    }

    // Use provider subscription current_end Unix timestamp when supplied
    const providerPeriodEndSec = Number(subEntity?.current_end || 0);
    const periodEndIso =
      Number.isFinite(providerPeriodEndSec) && providerPeriodEndSec > 1_600_000_000
        ? new Date(providerPeriodEndSec * 1000).toISOString()
        : null;

    let updated = null;
    try {
      updated = await applyPlanUpgrade({
        userId,
        planTier: candidateTier,
        razorpayCustomerId: customerId,
        razorpaySubscriptionId: subscriptionId,
        periodEndIso,
        paymentId: paymentId || dedupeEventId,
        checkoutId: checkout?.id || null,
      });
      if (!updated) {
        throw new Error("applyPlanUpgrade returned null");
      }
    } catch (dbErr) {
      await releaseBillingWebhookClaim(dedupeEventId);
      console.error("[Razorpay Webhook Upgrade Error]", dbErr);
      return NextResponse.json(
        { error: "Transient entitlement DB error; please retry webhook." },
        { status: 500 }
      );
    }

    if (updated) {
      await sendTransactionalEmail({
        to: updated.email,
        subject: `PixelWarden ${PLAN_LIMITS[candidateTier].name} plan is active`,
        text: [
          `Your PixelWarden ${PLAN_LIMITS[candidateTier].name} plan ($${PLAN_LIMITS[candidateTier].priceUsd}/mo) is now active.`,
          `Monitored store capacity: ${PLAN_LIMITS[candidateTier].storeLimit} storefront(s).`,
          `Automated sweep cadence: ${PLAN_LIMITS[candidateTier].sweepCadence}.`,
          `Support response SLA: ${PLAN_LIMITS[candidateTier].slaLabel}.`,
        ].join("\n"),
      });
    }

    return NextResponse.json({
      received: true,
      upgraded: Boolean(updated),
      planTier: candidateTier,
    });
  }

  // ---------------------------------------------------------------------------
  // 2. SUBSCRIPTION CANCELLATION / HALT / EXPIRATION
  // ---------------------------------------------------------------------------
  if (
    eventType === "subscription.cancelled" ||
    eventType === "subscription.halted" ||
    eventType === "subscription.completed" ||
    eventType === "subscription.expired"
  ) {
    const claim = await claimBillingWebhookEvent({
      eventId: dedupeEventId,
      eventType,
      userId: mergedNotes.user_id ? String(mergedNotes.user_id) : null,
    });
    if (!claim.claimed) {
      return NextResponse.json({ received: true, duplicate: true });
    }

    const updated = await updateBillingEntitlementStatus({
      userId: mergedNotes.user_id ? String(mergedNotes.user_id) : null,
      razorpaySubscriptionId: subscriptionId,
      action: "cancel",
    });
    return NextResponse.json({
      received: true,
      action: "canceled",
      entitlementUpdated: Boolean(updated),
    });
  }

  // ---------------------------------------------------------------------------
  // 3. PAYMENT FAILURE / PAST DUE
  // ---------------------------------------------------------------------------
  if (eventType === "payment.failed" || eventType === "subscription.pending") {
    const claim = await claimBillingWebhookEvent({
      eventId: dedupeEventId,
      eventType,
      userId: mergedNotes.user_id ? String(mergedNotes.user_id) : null,
    });
    if (!claim.claimed) {
      return NextResponse.json({ received: true, duplicate: true });
    }

    const updated = await updateBillingEntitlementStatus({
      userId: mergedNotes.user_id ? String(mergedNotes.user_id) : null,
      razorpaySubscriptionId: subscriptionId,
      paymentId,
      isSubscriptionEvent: eventType === "subscription.pending" || Boolean(subscriptionId),
      action: "past_due",
    });
    return NextResponse.json({
      received: true,
      action: "past_due",
      entitlementUpdated: Boolean(updated),
    });
  }

  // ---------------------------------------------------------------------------
  // 4. REFUND / CHARGEBACK REVOCATION (Revokes entitlement & voids referral commission)
  // ---------------------------------------------------------------------------
  if (
    eventType === "refund.created" ||
    eventType === "refund.processed" ||
    eventType === "payment.refunded"
  ) {
    const claim = await claimBillingWebhookEvent({
      eventId: dedupeEventId,
      eventType,
      userId: mergedNotes.user_id ? String(mergedNotes.user_id) : null,
    });
    if (!claim.claimed) {
      return NextResponse.json({ received: true, duplicate: true });
    }

    const updated = await updateBillingEntitlementStatus({
      userId: mergedNotes.user_id ? String(mergedNotes.user_id) : null,
      razorpaySubscriptionId: subscriptionId,
      paymentId,
      action: "refund",
    });
    return NextResponse.json({
      received: true,
      action: "refunded",
      entitlementUpdated: Boolean(updated),
    });
  }

  return NextResponse.json({ received: true, ignoredEvent: eventType });
}
