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
