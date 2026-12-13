import crypto from "node:crypto";
import { NextResponse } from "next/server";
import {
  applyPlanUpgrade,
  claimBillingWebhookEvent,
  getBillingCheckout,
  getCurrentUser,
} from "@/lib/data";
import { PLAN_LIMITS } from "@/lib/types";

/**
 * Verifies Razorpay Standard Checkout completion immediately after modal payment:
 * 1. Constant-time HMAC-SHA256 verification of `order_id|payment_id` against RAZORPAY_KEY_SECRET
 * 2. Server-to-server verification against Razorpay REST API (`/v1/orders` + `/v1/payments`)
 *    confirming exact USD currency, exact expected amount, bound checkout_id & owning user
 * 3. Captures authorized payment if not already captured
 * 4. Shares the exact same `billing_events` `payment_id UNIQUE` idempotency ledger as webhooks
 *    so instant verification + async webhook NEVER double-upgrade or double-commission.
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
      razorpay_payment_id?: string;
      razorpay_signature?: string;
    };

    const checkoutId = String(body.checkoutId || "").trim();
    const orderId = String(body.razorpay_order_id || "").trim();
    const paymentId = String(body.razorpay_payment_id || "").trim();
    const signature = String(body.razorpay_signature || "").trim();

    if (!checkoutId || !orderId || !paymentId || !signature) {
      return NextResponse.json(
        { error: "Missing payment verification fields." },
        { status: 400 }
      );
    }

    // 1. Verify HMAC-SHA256(order_id + "|" + payment_id, keySecret)
    const expectedSig = crypto
      .createHmac("sha256", keySecret)
      .update(`${orderId}|${paymentId}`)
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

    // 3. Server-to-server verify actual order & payment state from Razorpay API
    const authHeader = Buffer.from(`${keyId}:${keySecret}`).toString("base64");
    const [orderRes, paymentRes] = await Promise.all([
      fetch(`https://api.razorpay.com/v1/orders/${encodeURIComponent(orderId)}`, {
        headers: { Authorization: `Basic ${authHeader}` },
      }),
      fetch(
        `https://api.razorpay.com/v1/payments/${encodeURIComponent(paymentId)}`,
        {
          headers: { Authorization: `Basic ${authHeader}` },
        }
      ),
    ]);

    if (!orderRes.ok || !paymentRes.ok) {
      return NextResponse.json(
        { error: "Could not verify payment with Razorpay." },
        { status: 502 }
      );
    }

    const order = (await orderRes.json()) as {
      id?: string;
      receipt?: string;
      currency?: string;
      amount?: number;
    };
    let payment = (await paymentRes.json()) as {
      id?: string;
      order_id?: string;
      status?: string;
      currency?: string;
      amount?: number;
      customer_id?: string;
    };

    if (order.receipt !== checkout.id || payment.order_id !== orderId) {
      return NextResponse.json(
        { error: "Payment order does not match checkout session." },
        { status: 400 }
      );
    }

    const currency = String(payment.currency || order.currency || "").toUpperCase();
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

    // 4. Transactional idempotency claim (shared with webhook via UNIQUE payment_id)
    const claim = await claimBillingWebhookEvent({
      eventId: `checkout_verify:${paymentId}`,
      eventType: "checkout.verified",
      paymentId,
      userId: user.id,
      planTier: checkout.plan_tier,
      amountCents,
      currency,
    });

    let updated = user;
    if (claim.claimed) {
      const upgraded = await applyPlanUpgrade({
        userId: user.id,
        planTier: checkout.plan_tier,
        checkoutId: checkout.id,
        razorpayCustomerId: payment.customer_id || undefined,
        paymentId,
      });
      if (upgraded) updated = upgraded;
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
