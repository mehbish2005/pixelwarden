/**
 * App-Layer Enterprise Verification Suite
 * Proves severity mapping, coverage verdicts, stage-gated Fix Receipts,
 * billing resilience (declined upgrade protection, payment-only refund lookup,
 * retryable claim release), Partner Ledger separation, and Creator Grants.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import {
  classifyBugSeverity,
  compareRetestAgainstBaseline,
  evaluateScanCoverage,
} from "../src/lib/diagnostics";
import {
  applyPlanUpgrade,
  claimBillingWebhookEvent,
  createBillingCheckout,
  extractExactTargetUrl,
  getPartnerPortalData,
  grantCreatorAccessByUserId,
  lookupUserIdByPaymentId,
  releaseBillingWebhookClaim,
  updateBillingEntitlementStatus,
} from "../src/lib/data";
import { getLocalSqlite } from "../src/lib/local-sqlite";
import type { ScanRecord } from "../src/lib/types";

async function main() {
  // 1. Severity allowlist check
  for (const code of [
    "COLLECTOR_HTTP_ERROR",
    "CONSENT_PRE_ACCEPT_META_FIRED",
    "GA4_CONSENT_STUCK_DENIED",
    "GA4_CONSENT_AD_SIGNALS_DENIED",
    "GA4_CONSENT_NO_POST_ACCEPT_UPDATE",
  ]) {
    assert.equal(classifyBugSeverity(code), "critical", `${code} must be critical`);
  }
  console.log("✔ 1. Severity mapping keeps all 5 consent & collector defects CRITICAL");

  // 2. Coverage verdict checks (no fake green Pass!)
  const missingMetaAtcScan: ScanRecord = {
    id: "rpt_t1",
    store_id: null,
    user_id: null,
    domain: "shop.example.com",
    status: "completed",
    bug_count: 0,
    summary: {
      siteType: "ecommerce",
      ga4Ids: ["G-TEST1234"],
      metaIds: ["123456789"],
      tiktokIds: [],
      ga4HitCount: 3,
      metaHitCount: 1,
      tiktokHitCount: 0,
      productFound: true,
      productUrl: "https://shop.example.com/products/mug",
      atcConfirmed: true,
      atcMethod: "network:/cart/add.js",
      checkoutConfirmed: false,
      consentAccepted: "No blocking CMP banner",
      ga4SampleHits: [],
      metaSampleHits: [],
      warnings: [],
    },
    bugs: [
      {
        code: "META_ADD_TO_CART_NOT_FIRING",
        stage: "add_to_cart",
        url: "https://shop.example.com/products/mug",
        pixelId: "123456789",
        severity: "warning",
        detail: "Meta AddToCart not observed after cart mutation",
      },
    ],
    proof_png_url: null,
    error_message: null,
    created_at: new Date().toISOString(),
    completed_at: new Date().toISOString(),
  };
  const covMissingMeta = evaluateScanCoverage(missingMetaAtcScan);
  assert.equal(covMissingMeta.verdict, "partial", "Missing Meta AddToCart must NOT return pass");

  const googleAdsOnlyScan: ScanRecord = {
    ...missingMetaAtcScan,
    id: "rpt_t2",
    bugs: [],
    summary: {
      ...missingMetaAtcScan.summary!,
      ga4Ids: [],
      metaIds: [],
      ga4HitCount: 0,
      metaHitCount: 0,
      googleAdsIds: ["AW-999111"],
      googleAdsHitCount: 1,
    },
  };
  const covGadsOnly = evaluateScanCoverage(googleAdsOnlyScan);
  assert.equal(covGadsOnly.verdict, "partial", "Google Ads alone must NOT return pass");
  console.log("✔ 2. Coverage evaluator blocks fake green Pass on missing Meta cart & Google Ads-only hits");

  // 3. Stage-specific Fix Receipt check (checkout bug MUST stay open if checkout was skipped!)
  const baselineCheckoutBug: ScanRecord = {
    ...missingMetaAtcScan,
    id: "rpt_base",
    bug_count: 1,
    summary: { ...missingMetaAtcScan.summary!, checkoutConfirmed: true },
    bugs: [
      {
        code: "META_DUPLICATE_INITIATECHECKOUT",
        stage: "checkout",
        url: "https://shop.example.com/checkouts/c/1",
        pixelId: "123456789",
        severity: "critical",
        detail: "Meta Pixel fired InitiateCheckout 2x",
      },
    ],
  };
  const retestSkippedCheckout: ScanRecord = {
    ...missingMetaAtcScan,
    id: "rpt_retest_skip",
    bug_count: 0,
    bugs: [],
    summary: { ...missingMetaAtcScan.summary!, checkoutConfirmed: false },
  };
  const receiptSkip = compareRetestAgainstBaseline(baselineCheckoutBug, retestSkippedCheckout);
  assert.equal(receiptSkip.status, "inconclusive", "Checkout defect MUST stay inconclusive if checkout wasn't reached");
  assert.equal(receiptSkip.unverifiedBugs.length, 1);
  assert.equal(receiptSkip.resolvedBugs.length, 0);

  const retestWithCheckout: ScanRecord = {
    ...retestSkippedCheckout,
    id: "rpt_retest_ok",
    summary: { ...missingMetaAtcScan.summary!, checkoutConfirmed: true },
  };
  const receiptOk = compareRetestAgainstBaseline(baselineCheckoutBug, retestWithCheckout);
  assert.equal(receiptOk.status, "resolved", "Checkout defect resolves ONLY when checkout is actually re-verified");
  assert.equal(receiptOk.resolvedBugs.length, 1);
  console.log("✔ 3. Stage-verified Fix Receipts keep checkout defects open when checkout is skipped");

  // 4. Exact Target URL / Shopify Draft Theme Preview preservation
  assert.equal(extractExactTargetUrl("allbirds.com"), null);
  assert.equal(
    extractExactTargetUrl("https://store.example.com/?preview_theme_id=123456"),
    "https://store.example.com/?preview_theme_id=123456"
  );
  assert.equal(
    extractExactTargetUrl("store.example.com/products/kettle?variant=99"),
    "https://store.example.com/products/kettle?variant=99"
  );
  console.log("✔ 4. Exact URL extractor preserves Shopify preview_theme_id & product paths cleanly");

  // 5. Local SQLite Billing + Payment-Only Refund + Declined Upgrade Protection + Partner Ledger + Creator Grant
  // Force local SQLite mode explicitly in this isolated script (never touches Supabase cloud!)
  delete process.env.NEXT_PUBLIC_SUPABASE_URL;
  delete process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
  delete process.env.SUPABASE_SERVICE_ROLE_KEY;

  const db = getLocalSqlite();
  const suffix = `qa_${Date.now()}`;
  const uid = `usr_${suffix}`;
  const creatorUid = `usr_cr_${suffix}`;
  const partnerCode = `part_${suffix}`;
  const payId = `pay_${suffix}`;
  const now = new Date().toISOString();

  try {
    db.prepare(
      `INSERT INTO auth_users (id, email, password_hash, email_verified, created_at)
       VALUES (?, ?, 'test_hash', 1, ?)`
    ).run(uid, `${uid}@example.test`, now);
    db.prepare(
      `INSERT INTO auth_users (id, email, password_hash, email_verified, created_at)
       VALUES (?, ?, 'test_hash', 1, ?)`
    ).run(creatorUid, `${creatorUid}@example.test`, now);
    db.prepare(
      `INSERT INTO profiles (id, email, full_name, plan_tier, plan_status, store_limit, referred_by_code, created_at)
       VALUES (?, ?, 'QA User', 'free', 'active', 0, ?, ?)`
    ).run(uid, `${uid}@example.test`, partnerCode, now);
    db.prepare(
      `INSERT INTO profiles (id, email, full_name, plan_tier, plan_status, store_limit, created_at)
       VALUES (?, ?, 'Creator QA', 'free', 'active', 0, ?)`
    ).run(creatorUid, `${creatorUid}@example.test`, now);

    // 5a. Claim -> Release -> Re-claim (proves retryable claim pattern after transient DB error!)
    const evId = `evt_${suffix}`;
    const c1 = await claimBillingWebhookEvent({
      eventId: evId,
      eventType: "payment.captured",
      paymentId: payId,
      userId: uid,
      planTier: "agency",
      amountCents: 9900,
      currency: "USD",
    });
    assert.equal(c1.claimed, true);
    await releaseBillingWebhookClaim(evId);
    const c2 = await claimBillingWebhookEvent({
      eventId: evId,
      eventType: "payment.captured",
      paymentId: payId,
      userId: uid,
      planTier: "agency",
      amountCents: 9900,
      currency: "USD",
    });
    assert.equal(c2.claimed, true, "Released claim MUST be retryable");

    const chk = await createBillingCheckout({ userId: uid, planTier: "agency" });
    const upgraded = await applyPlanUpgrade({
      userId: uid,
      planTier: "agency",
      checkoutId: chk.id,
      paymentId: payId,
      razorpaySubscriptionId: `sub_${suffix}`,
    });
    assert.equal(upgraded?.plan_tier, "agency");
    assert.equal(upgraded?.store_limit, 15);

    // 5b. Declined one-time upgrade order MUST NOT put already-active Agency user into past_due!
    const afterDeclinedUpgrade = await updateBillingEntitlementStatus({
      userId: uid,
      razorpaySubscriptionId: null,
      isSubscriptionEvent: false,
      action: "past_due",
    });
    assert.equal(afterDeclinedUpgrade?.plan_status, "active", "Declined upgrade MUST NOT break active paid workspace");
    assert.equal(afterDeclinedUpgrade?.plan_tier, "agency");

    // 5c. Partner Ledger separates pending, payable, paid, voided (pending MUST NOT count in verified monthlyRecurringUsd!)
    db.prepare(
      `INSERT INTO partner_referrals (id, partner_code, referred_user_email, plan_tier, amount_usd, commission_usd, payment_id, status, created_at)
       VALUES (?, ?, 'paid@example.test', 'agency', 99, 34.65, ?, 'paid', ?)`
    ).run(`ref_paid_${suffix}`, partnerCode, `pay_paid_${suffix}`, now);
    db.prepare(
      `INSERT INTO partner_referrals (id, partner_code, referred_user_email, plan_tier, amount_usd, commission_usd, payment_id, status, created_at)
       VALUES (?, ?, 'payable@example.test', 'starter', 49, 17.15, ?, 'payable', ?)`
    ).run(`ref_pay_${suffix}`, partnerCode, `pay_pay_${suffix}`, now);

    const ledgerBeforeRefund = await getPartnerPortalData(partnerCode);
    assert.equal(ledgerBeforeRefund.pendingUsd, 34.65);
    assert.equal(ledgerBeforeRefund.payableUsd, 17.15);
    assert.equal(ledgerBeforeRefund.paidUsd, 34.65);
    assert.equal(ledgerBeforeRefund.monthlyRecurringUsd, 51.8, "Verified net earned must sum ONLY payable + paid");

    // 5d. Payment-only refund (NO userId, NO subscriptionId — ONLY paymentId!) MUST resolve user, revoke plan & void commission!
    const lookedUp = await lookupUserIdByPaymentId(payId);
    assert.equal(lookedUp, uid);
    const afterRefund = await updateBillingEntitlementStatus({
      userId: null,
      razorpaySubscriptionId: null,
      paymentId: payId,
      action: "refund",
    });
    assert.equal(afterRefund?.plan_tier, "free", "Payment-only refund MUST revoke paid tier");
    assert.equal(afterRefund?.plan_status, "canceled");
    const ledgerAfterRefund = await getPartnerPortalData(partnerCode);
    assert.equal(ledgerAfterRefund.pendingUsd, 0);
    assert.equal(ledgerAfterRefund.voidedUsd, 34.65);
    assert.equal(ledgerAfterRefund.monthlyRecurringUsd, 51.8);

    // 5e. Complimentary Creator Grant (separate from paid billing, verified user ID, exact Agency limits)
    const creator = await grantCreatorAccessByUserId(creatorUid);
    assert.equal(creator?.plan_tier, "agency");
    assert.equal(creator?.store_limit, 15);
    assert.equal(creator?.creator_grant, true);
    assert.equal(creator?.current_period_end, null);

    console.log("✔ 5. Billing hardening, payment-only refund, Partner Ledger separation & Creator Grant all verified!");
  } finally {
    // Clean up temporary QA test rows cleanly
    db.prepare("DELETE FROM partner_referrals WHERE partner_code = ?").run(partnerCode);
    db.prepare("DELETE FROM billing_events WHERE user_id IN (?, ?)").run(uid, creatorUid);
    db.prepare("DELETE FROM billing_checkouts WHERE user_id IN (?, ?)").run(uid, creatorUid);
    db.prepare("DELETE FROM profiles WHERE id IN (?, ?)").run(uid, creatorUid);
    db.prepare("DELETE FROM auth_users WHERE id IN (?, ?)").run(uid, creatorUid);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
