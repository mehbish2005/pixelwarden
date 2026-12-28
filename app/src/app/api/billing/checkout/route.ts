import { NextResponse } from "next/server";
import {
  applyPlanUpgrade,
  createBillingCheckout,
  getCurrentUser,
} from "@/lib/data";
import { isLocalSandboxRequest } from "@/lib/security";
import { normalizePlanTier, PLAN_LIMITS } from "@/lib/types";

/**
 * Initiates Razorpay International USD Checkout in production.
 * - Creates a server-owned `billing_checkouts` record binding (checkout_id, user_id, plan_tier, expected_currency, expected_amount_cents).
 * - Strictly blocks self-service free upgrades on any non-localhost / cloud deployment.
 */
export async function POST(req: Request) {
  const user = await getCurrentUser();
  if (!user) {
    return NextResponse.json({ error: "Sign in to upgrade your plan." }, { status: 401 });
  }

  try {
    const body = await req.json();
    const targetPlan = normalizePlanTier(body.planTier);
    if (targetPlan === "free") {
      return NextResponse.json({ error: "Invalid plan tier." }, { status: 400 });
    }

    const razorpayKeyId = process.env.RAZORPAY_KEY_ID?.trim();
    const razorpayKeySecret = process.env.RAZORPAY_KEY_SECRET?.trim();
    const planMeta = PLAN_LIMITS[targetPlan];

    // 1. Preferred Production Path A: Razorpay Subscriptions API when recurring plan IDs are configured
    const subPlanIdMap: Record<Exclude<typeof targetPlan, "free">, string | undefined> = {
      starter: process.env.RAZORPAY_PLAN_ID_STARTER?.trim(),
      agency: process.env.RAZORPAY_PLAN_ID_AGENCY?.trim(),
      scale: process.env.RAZORPAY_PLAN_ID_SCALE?.trim(),
    };
    const configuredSubPlanId = subPlanIdMap[targetPlan];

    if (razorpayKeyId && razorpayKeySecret && configuredSubPlanId) {
      const checkout = await createBillingCheckout({
        userId: user.id,
        planTier: targetPlan,
      });
      const authHeader = Buffer.from(
        `${razorpayKeyId}:${razorpayKeySecret}`
      ).toString("base64");

      const rzpRes = await fetch("https://api.razorpay.com/v1/subscriptions", {
        method: "POST",
        headers: {
          Authorization: `Basic ${authHeader}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          plan_id: configuredSubPlanId,
          total_count: 120,
          quantity: 1,
          customer_notify: 1,
          notes: {
            app: "pixelwarden",
            checkout_id: checkout.id,
            user_id: user.id,
            plan_tier: targetPlan,
            ...(user.referred_by_code
              ? { referred_by_code: user.referred_by_code }
              : {}),
          },
        }),
      });

      const rzpJson = (await rzpRes.json().catch(() => ({}))) as {
        id?: string;
        short_url?: string;
        error?: { description?: string };
      };
      if (!rzpRes.ok || !rzpJson.id) {
        console.error(
          "[Razorpay Subscription API Error]",
          rzpRes.status,
          rzpJson?.error?.description || "unknown"
        );
        return NextResponse.json(
          {
            error:
              rzpJson?.error?.description ||
              "Could not create Razorpay subscription. Please try again.",
          },
          { status: 502 }
        );
      }

      return NextResponse.json({
        mode: "razorpay-subscription",
        checkoutId: checkout.id,
        subscriptionId: rzpJson.id,
        shortUrl: rzpJson.short_url || null,
        keyId: razorpayKeyId,
        amount: checkout.expected_amount_cents,
        currency: "USD",
        billingCycle: "recurring_monthly",
        name: "PixelWarden",
        description: `${planMeta.name} Monthly Subscription · ${planMeta.storeLimit} stores · ${planMeta.sweepCadence}`,
        prefill: {
          name: user.full_name || user.company_name || user.email.split("@")[0],
          email: user.email,
        },
      });
    }

    // 1b. Production Path B: Server-side Razorpay Orders API (30-day pass, honest one-time payment)
    if (razorpayKeyId && razorpayKeySecret) {
      const checkout = await createBillingCheckout({
        userId: user.id,
        planTier: targetPlan,
      });

      const authHeader = Buffer.from(
        `${razorpayKeyId}:${razorpayKeySecret}`
      ).toString("base64");

      const rzpRes = await fetch("https://api.razorpay.com/v1/orders", {
        method: "POST",
        headers: {
          Authorization: `Basic ${authHeader}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          amount: checkout.expected_amount_cents,
          currency: "USD",
          receipt: checkout.id,
          notes: {
            app: "pixelwarden",
            checkout_id: checkout.id,
            user_id: user.id,
            plan_tier: targetPlan,
            ...(user.referred_by_code
              ? { referred_by_code: user.referred_by_code }
              : {}),
          },
        }),
      });

      const rzpJson = (await rzpRes.json().catch(() => ({}))) as {
        id?: string;
        amount?: number;
        currency?: string;
        error?: { description?: string };
      };
      if (!rzpRes.ok || !rzpJson.id) {
        console.error(
          "[Razorpay Order API Error]",
          rzpRes.status,
          rzpJson?.error?.description || "unknown"
        );
        return NextResponse.json(
          {
            error:
              rzpJson?.error?.description ||
              "Could not create Razorpay checkout order. Please try again.",
          },
          { status: 502 }
        );
      }

      return NextResponse.json({
        mode: "razorpay-order",
        checkoutId: checkout.id,
        orderId: rzpJson.id,
        keyId: razorpayKeyId,
        amount: checkout.expected_amount_cents,
        currency: "USD",
        billingCycle: "one_time_30d",
        name: "PixelWarden",
        description: `${planMeta.name} 30-Day Pass (one-time, no auto-renewal) · ${planMeta.storeLimit} stores`,
        prefill: {
          name: user.full_name || user.company_name || user.email.split("@")[0],
          email: user.email,
        },
      });
    }

    // 2. Fallback: Static Razorpay Payment Page URLs if configured
    const starterLink =
      process.env.NEXT_PUBLIC_RAZORPAY_STARTER_LINK ||
      process.env.NEXT_PUBLIC_RAZORPAY_STORE_LINK;
    const agencyLink = process.env.NEXT_PUBLIC_RAZORPAY_AGENCY_LINK;
    const scaleLink = process.env.NEXT_PUBLIC_RAZORPAY_SCALE_LINK;

    const liveUrl =
      targetPlan === "scale"
        ? scaleLink
        : targetPlan === "agency"
          ? agencyLink
          : starterLink;

    if (liveUrl) {
      const checkout = await createBillingCheckout({
        userId: user.id,
        planTier: targetPlan,
      });
      const url = new URL(liveUrl);
      url.searchParams.set("email", user.email);
      url.searchParams.set("notes[checkout_id]", checkout.id);
      url.searchParams.set("notes[user_id]", user.id);
      url.searchParams.set("notes[plan_tier]", targetPlan);
      if (user.referred_by_code) {
        url.searchParams.set("notes[referred_by_code]", user.referred_by_code);
      }
      return NextResponse.json({
        mode: "razorpay-live",
        checkoutId: checkout.id,
        checkoutUrl: url.toString(),
      });
    }

    // Strict Production Guard: NEVER allow free tier self-upgrade outside localhost preview
    if (!isLocalSandboxRequest(req)) {
      return NextResponse.json(
        {
          error:
            "Payment links are currently being configured. Contact support for immediate manual activation.",
        },
        { status: 503 }
      );
    }

    const localPaymentId = `pay_local_${targetPlan}_${Date.now()}`;
    const updated = await applyPlanUpgrade({
      userId: user.id,
      planTier: targetPlan,
      razorpayCustomerId: `cust_local_${user.id.slice(0, 8)}`,
      razorpaySubscriptionId: `sub_local_${targetPlan}_${Date.now()}`,
      paymentId: localPaymentId,
    });

    return NextResponse.json({
      mode: "local-test-upgrade",
      user: updated,
      plan: PLAN_LIMITS[targetPlan],
    });
  } catch {
    return NextResponse.json({ error: "Unable to initiate checkout." }, { status: 400 });
  }
}
