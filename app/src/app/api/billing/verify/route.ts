import crypto from "node:crypto";
import { NextResponse } from "next/server";
import {
  applyPlanUpgrade,
  claimBillingWebhookEvent,
  getBillingCheckout,
  getCurrentUser,
  releaseBillingWebhookClaim,
} from "@/lib/data";
import { PLAN_LIMITS } from "@/lib/types";

/**
 * Verifies Razorpay Standard Checkout completion (both Subscriptions and Orders):
 * 1. Constant-time HMAC-SHA256 verification:
 *    - Subscriptions: `payment_id|subscription_id`
 *    - Orders: `order_id|payment_id`
 * 2. Server-to-server verification against Razorpay REST API confirming USD currency, amount & bound checkout_id
 * 3. Retry-safe entitlement upgrade: if the DB write fails after claim, releases the claim so retry succeeds
 */
export async function POST(req: Request) {
  const user = await getCurrentUser();
  if (!user) {
    return NextResponse.json({ error: "Sign in required." }, { status: 401 });
  }

  const keyId = process.env.RAZORPAY_KEY_ID?.trim();
  const keySecret = process.env.RAZORPAY_KEY_SECRET?.trim();
  if (!keyId || !keySecret) {
    return NextResponse.json(
      { error: "Razorpay API keys are not configured." },
      { status: 503 }
    );
  }

  try {
    const body = (await req.json()) as {
      checkoutId?: string;
      razorpay_order_id?: string;
      razorpay_subscription_id?: string;
      razorpay_payment_id?: string;
      razorpay_signature?: string;
    };

    const checkoutId = String(body.checkoutId || "").trim();
    const orderId = String(body.razorpay_order_id || "").trim();
    const subscriptionId = String(body.razorpay_subscription_id || "").trim();
    const paymentId = String(body.razorpay_payment_id || "").trim();
    const signature = String(body.razorpay_signature || "").trim();

    const isSubscription = Boolean(subscriptionId);
    if (!checkoutId || !paymentId || !signature || (!orderId && !subscriptionId)) {
      return NextResponse.json(
        { error: "Missing payment verification fields." },
        { status: 400 }
      );
    }

    // 1. Constant-time HMAC-SHA256 signature verification
    const signInput = isSubscription
      ? `${paymentId}|${subscriptionId}`
      : `${orderId}|${paymentId}`;
    const expectedSig = crypto
      .createHmac("sha256", keySecret)
      .update(signInput)
      .digest("hex");

    const sigBuf = Buffer.from(signature);
    const expBuf = Buffer.from(expectedSig);
    if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) {
      return NextResponse.json(
        { error: "Invalid payment signature." },
        { status: 401 }
      );
    }

    // 2. Verify server-owned checkout belongs to this authenticated user
    const checkout = await getBillingCheckout(checkoutId);
    if (!checkout || checkout.user_id !== user.id) {
      return NextResponse.json(
        { error: "Checkout session not found for this account." },
        { status: 404 }
      );
    }

    // 3. Server-to-server verify actual order/subscription & payment state from Razorpay API
    const authHeader = Buffer.from(`${keyId}:${keySecret}`).toString("base64");
    const entityUrl = isSubscription
      ? `https://api.razorpay.com/v1/subscriptions/${encodeURIComponent(subscriptionId)}`
      : `https://api.razorpay.com/v1/orders/${encodeURIComponent(orderId)}`;

    const [entityRes, paymentRes] = await Promise.all([
      fetch(entityUrl, { headers: { Authorization: `Basic ${authHeader}` } }),
      fetch(`https://api.razorpay.com/v1/payments/${encodeURIComponent(paymentId)}`, {
        headers: { Authorization: `Basic ${authHeader}` },
      }),
    ]);

    if (!entityRes.ok || !paymentRes.ok) {
      return NextResponse.json(
        { error: "Could not verify payment with Razorpay." },
        { status: 502 }
      );
    }

    const entity = (await entityRes.json()) as {
      id?: string;
      receipt?: string;
      currency?: string;
      amount?: number;
      current_end?: number;
      notes?: Record<string, unknown>;
    };
    let payment = (await paymentRes.json()) as {
      id?: string;
      order_id?: string;
      subscription_id?: string;
      status?: string;
      currency?: string;
      amount?: number;
      customer_id?: string;
    };

    if (isSubscription) {
      const noteCheckoutId = String(entity.notes?.checkout_id || "");
      if (noteCheckoutId && noteCheckoutId !== checkout.id) {
        return NextResponse.json(
          { error: "Subscription does not match checkout session." },
          { status: 400 }
        );
      }
    } else if (entity.receipt !== checkout.id || payment.order_id !== orderId) {
      return NextResponse.json(
        { error: "Payment order does not match checkout session." },
        { status: 400 }
      );
    }

    const currency = String(payment.currency || entity.currency || "").toUpperCase();
    const amountCents = Number(payment.amount || 0);
    if (currency !== checkout.expected_currency || amountCents < checkout.expected_amount_cents) {
      return NextResponse.json(
        { error: "Settled currency or amount does not match expected USD plan price." },
        { status: 400 }
      );
    }

    // Auto-capture if Razorpay left the payment in `authorized` state
    if (payment.status === "authorized") {
      const capRes = await fetch(
        `https://api.razorpay.com/v1/payments/${encodeURIComponent(paymentId)}/capture`,
        {
          method: "POST",
          headers: {
            Authorization: `Basic ${authHeader}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            amount: checkout.expected_amount_cents,
            currency: "USD",
          }),
        }
      );
      if (capRes.ok) {
        payment = (await capRes.json()) as typeof payment;
      }
    }

    if (payment.status !== "captured") {
      return NextResponse.json(
        {
          pending: true,
          message:
            "Payment is processing with your bank. Your plan will unlock automatically once Razorpay confirms settlement.",
        },
        { status: 202 }
      );
    }

    const periodEndIso =
      isSubscription && Number(entity.current_end || 0) > 1_600_000_000
        ? new Date(Number(entity.current_end) * 1000).toISOString()
        : null;

    // 4. Retry-safe transactional idempotency claim
    const claimEventId = `checkout_verify:${paymentId}`;
    const claim = await claimBillingWebhookEvent({
      eventId: claimEventId,
      eventType: isSubscription ? "subscription.verified" : "checkout.verified",
      paymentId,
      userId: user.id,
      planTier: checkout.plan_tier,
      amountCents,
      currency,
    });

    let updated = user;
    const needsApply = claim.claimed || checkout.status !== "paid" || user.plan_tier !== checkout.plan_tier;
    if (needsApply) {
      try {
        const upgraded = await applyPlanUpgrade({
          userId: user.id,
          planTier: checkout.plan_tier,
          checkoutId: checkout.id,
          razorpayCustomerId: payment.customer_id || undefined,
          razorpaySubscriptionId: isSubscription ? subscriptionId : undefined,
          periodEndIso,
          paymentId,
        });
        if (!upgraded) {
          throw new Error("Profile entitlement row did not update.");
        }
        updated = upgraded;
      } catch (dbErr) {
        if (claim.claimed) {
          await releaseBillingWebhookClaim(claimEventId);
        }
        console.error("[Razorpay Verify DB Apply Error]", dbErr);
        return NextResponse.json(
          { error: "Payment was captured, but entitlement update failed transiently. Please retry." },
          { status: 500 }
        );
      }
    } else {
      const refreshed = await getCurrentUser();
      if (refreshed) updated = refreshed;
    }

    return NextResponse.json({
      ok: true,
      user: updated,
      plan: PLAN_LIMITS[checkout.plan_tier],
    });
  } catch (err) {
    console.error("[Razorpay Verify Error]", err);
    return NextResponse.json(
      { error: "Unable to verify payment right now." },
      { status: 500 }
    );
  }
}
