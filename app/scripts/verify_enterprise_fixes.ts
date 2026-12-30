/**
 * App-Layer Enterprise Verification Suite
 * Proves severity mapping, coverage verdicts, stage-gated Fix Receipts,
 * billing resilience (declined upgrade protection, payment-only refund lookup,
 * retryable claim release), Partner Ledger separation, and Creator Grants.
 */
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import vm from "node:vm";
import { GET as getProofRoute } from "../src/app/api/proofs/[id]/route";
import { GET as getScanRoute } from "../src/app/api/scans/[id]/route";
import { POST as postRetestRoute } from "../src/app/api/scans/[id]/retest/route";
import { POST as postTelemetryCollect } from "../src/app/api/telemetry/collect/route";
import { POST as postScanResultWebhook } from "../src/app/api/webhooks/scan-result/route";
import {
  runLegacyProofInventory,
  verifyPublicUrlInaccessible,
} from "./migrate_private_proofs";
import {
  classifyBugSeverity,
  compareRetestAgainstBaseline,
  computeCriticalFingerprint,
  didRetestVerifyBugStage,
  evaluateScanCoverage,
} from "../src/lib/diagnostics";
import {
  addMonitoredStore,
  applyPlanUpgrade,
  areRevisionsEqual,
  attachScanProofPng,
  canAccessBaselineForRetest,
  canAccessScanReport,
  claimBillingWebhookEvent,
  createBillingCheckout,
  createReportShareToken,
  createScanRecord,
  deriveStoreIngestToken,
  extractExactTargetUrl,
  getPartnerPortalData,
  getScanRecord,
  getStoreHealthHistory,
  getStorePurchaseReconciliation,
  grantCreatorAccessByUserId,
  isScanPrivateReport,
  lookupUserIdByPaymentId,
  migrateLegacyPrivateProofWithAdapter,
  normalizeIsoTimestamp,
  recordTelemetryEvent,
  releaseBillingWebhookClaim,
  removeMonitoredStore,
  toPublicScanDto,
  updateBillingEntitlementStatus,
  updateScanRecord,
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

  // 3b. P0 Regression Gate: Checkout reached with UNRESPONDED (`attempted`) checkout event MUST NOT pass or resolve Fix Receipt!
  const retestAttemptedCheckout: ScanRecord = {
    ...retestWithCheckout,
    id: "rpt_retest_attempted",
    summary: {
      ...missingMetaAtcScan.summary!,
      checkoutConfirmed: true,
      eventMatrix: [
        {
          stage: "homepage",
          action: "Page load",
          destination: "GA4",
          pixelId: "G-TEST1234",
          expectedEvent: "page_view",
          status: "verified",
          httpStatus: 204,
          deliveryState: "endpoint_accepted",
          evidence: "1x collector responded (HTTP 204)",
        },
        {
          stage: "add_to_cart",
          action: "Cart confirmed (network:/cart/add.js)",
          destination: "GA4",
          pixelId: "G-TEST1234",
          expectedEvent: "add_to_cart",
          status: "verified",
          httpStatus: 204,
          deliveryState: "endpoint_accepted",
          evidence: "1x collector responded (HTTP 204)",
        },
        {
          stage: "checkout",
          action: "Checkout reached (route:/checkout)",
          destination: "Meta Pixel",
          pixelId: "123456789",
          expectedEvent: "InitiateCheckout",
          status: "attempted",
          httpStatus: null,
          deliveryState: "attempted",
          evidence: "1x request sent (no HTTP response confirmed)",
        },
      ],
    },
  };
  const covAttemptedCo = evaluateScanCoverage(retestAttemptedCheckout);
  assert.equal(covAttemptedCo.verdict, "partial", "Unresponded checkout hit MUST NOT produce pass/Full funnel verified");
  assert.ok(!/FULL FUNNEL VERIFIED/i.test(covAttemptedCo.headline));
  const receiptAttemptedCo = compareRetestAgainstBaseline(baselineCheckoutBug, retestAttemptedCheckout);
  assert.equal(receiptAttemptedCo.status, "inconclusive", "Unresponded checkout hit MUST keep prior checkout defect open");
  assert.equal(receiptAttemptedCo.unverifiedBugs.length, 1);
  assert.equal(receiptAttemptedCo.resolvedBugs.length, 0);

  // 3c. P0 Regression Gate: /checkout returning HTTP 404 MUST NOT produce Full funnel verified or close checkout defect!
  const retest404Checkout: ScanRecord = {
    ...retestSkippedCheckout,
    id: "rpt_retest_404",
    summary: {
      ...missingMetaAtcScan.summary!,
      checkoutConfirmed: false,
      checkoutHttpStatus: 404,
      checkoutMethod: "Checkout route returned HTTP 404",
      eventMatrix: [
        {
          stage: "homepage",
          action: "Page load",
          destination: "GA4",
          pixelId: "G-TEST1234",
          expectedEvent: "page_view",
          status: "verified",
          httpStatus: 204,
          deliveryState: "endpoint_accepted",
          evidence: "1x collector responded (HTTP 204)",
        },
        {
          stage: "add_to_cart",
          action: "Cart confirmed (network:/cart/add.js)",
          destination: "GA4",
          pixelId: "G-TEST1234",
          expectedEvent: "add_to_cart",
          status: "verified",
          httpStatus: 204,
          deliveryState: "endpoint_accepted",
          evidence: "1x collector responded (HTTP 204)",
        },
        {
          stage: "checkout",
          action: "Initiate checkout",
          destination: "Checkout Step",
          pixelId: "",
          expectedEvent: "begin_checkout / InitiateCheckout",
          status: "not_tested",
          httpStatus: 404,
          deliveryState: "failed",
          evidence: "Checkout route failed with HTTP 404 (checkout page did not load).",
        },
      ],
    },
  };
  const cov404Co = evaluateScanCoverage(retest404Checkout);
  assert.equal(cov404Co.verdict, "partial", "/checkout HTTP 404 MUST downgrade verdict to partial");
  assert.match(cov404Co.headline, /CHECKOUT FAILED TO LOAD/i);
  const receipt404Co = compareRetestAgainstBaseline(baselineCheckoutBug, retest404Checkout);
  assert.equal(receipt404Co.status, "inconclusive");
  assert.equal(receipt404Co.unverifiedBugs.length, 1);

  // 3d. P0 Regression Gate: Missing homepage page_view or 302-only redirect MUST NOT produce pass!
  const missingHomeMatrixScan: ScanRecord = {
    ...retestWithCheckout,
    id: "rpt_home_missing",
    summary: {
      ...missingMetaAtcScan.summary!,
      checkoutConfirmed: true,
      eventMatrix: [
        {
          stage: "homepage",
          action: "Page load",
          destination: "GA4",
          pixelId: "G-TEST1234",
          expectedEvent: "page_view",
          status: "missing",
          httpStatus: null,
          deliveryState: "not_observed",
          evidence: "Not observed in browser network capture",
        },
        {
          stage: "add_to_cart",
          action: "Cart confirmed",
          destination: "GA4",
          pixelId: "G-TEST1234",
          expectedEvent: "add_to_cart",
          status: "verified",
          httpStatus: 204,
          deliveryState: "endpoint_accepted",
          evidence: "1x collector responded (HTTP 204)",
        },
        {
          stage: "checkout",
          action: "Checkout reached",
          destination: "GA4",
          pixelId: "G-TEST1234",
          expectedEvent: "begin_checkout",
          status: "verified",
          httpStatus: 204,
          deliveryState: "endpoint_accepted",
          evidence: "1x collector responded (HTTP 204)",
        },
      ],
    },
  };
  assert.equal(
    evaluateScanCoverage(missingHomeMatrixScan).verdict,
    "partial",
    "Missing homepage page_view row MUST prevent Full funnel verified"
  );

  // 3e. P1 Regression Gate: Missing product_page view_item row MUST keep verdict partial (NEVER Full funnel verified!)
  const missingProductMatrixScan: ScanRecord = {
    ...retestWithCheckout,
    id: "rpt_prod_missing",
    summary: {
      ...missingMetaAtcScan.summary!,
      checkoutConfirmed: true,
      eventMatrix: [
        {
          stage: "homepage",
          action: "Page load",
          destination: "GA4",
          pixelId: "G-TEST1234",
          expectedEvent: "page_view",
          status: "verified",
          httpStatus: 204,
          deliveryState: "endpoint_accepted",
          evidence: "1x collector responded (HTTP 204)",
        },
        {
          stage: "product_page",
          action: "Product page view",
          destination: "GA4",
          pixelId: "G-TEST1234",
          expectedEvent: "view_item",
          status: "missing",
          httpStatus: null,
          deliveryState: "not_observed",
          evidence: "Not observed in browser network capture",
        },
        {
          stage: "add_to_cart",
          action: "Cart confirmed",
          destination: "GA4",
          pixelId: "G-TEST1234",
          expectedEvent: "add_to_cart",
          status: "verified",
          httpStatus: 204,
          deliveryState: "endpoint_accepted",
          evidence: "1x collector responded (HTTP 204)",
        },
        {
          stage: "checkout",
          action: "Checkout reached",
          destination: "GA4",
          pixelId: "G-TEST1234",
          expectedEvent: "begin_checkout",
          status: "verified",
          httpStatus: 204,
          deliveryState: "endpoint_accepted",
          evidence: "1x collector responded (HTTP 204)",
        },
      ],
    },
  };
  const covMissingProd = evaluateScanCoverage(missingProductMatrixScan);
  assert.equal(covMissingProd.verdict, "partial", "Missing product view_item MUST prevent Full funnel verified");
  assert.match(covMissingProd.headline, /PRODUCT SIGNAL UNCONFIRMED/i);
  console.log("✔ 3. Stage-verified Fix Receipts & Coverage gate block 404 checkout, unresponded hits, missing homepage & missing product signals");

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

    // 5f. P0 Regression Gate: Async Phase-2 Proof PNG upload MUST preserve summary, eventMatrix, bugs & completed_at across repeat calls!
    const createdScan = await createScanRecord({
      domain: "proof-preserve.example.com",
      userId: uid,
      storeId: null,
    });
    const fullSummary = {
      ...missingMetaAtcScan.summary!,
      checkoutConfirmed: true,
      eventMatrix: [
        {
          stage: "homepage",
          action: "Page load",
          destination: "GA4",
          pixelId: "G-PROOF1234",
          expectedEvent: "page_view",
          status: "verified" as const,
          httpStatus: 204,
          deliveryState: "endpoint_accepted" as const,
          evidence: "1x collector responded (HTTP 204)",
        },
        {
          stage: "product_page",
          action: "Product page view",
          destination: "GA4",
          pixelId: "G-PROOF1234",
          expectedEvent: "view_item",
          status: "verified" as const,
          httpStatus: 204,
          deliveryState: "endpoint_accepted" as const,
          evidence: "1x collector responded (HTTP 204)",
        },
        {
          stage: "add_to_cart",
          action: "Cart confirmed",
          destination: "GA4",
          pixelId: "G-PROOF1234",
          expectedEvent: "add_to_cart",
          status: "verified" as const,
          httpStatus: 204,
          deliveryState: "endpoint_accepted" as const,
          evidence: "2x collector responded (HTTP 204)",
        },
        {
          stage: "checkout",
          action: "Checkout reached",
          destination: "GA4",
          pixelId: "G-PROOF1234",
          expectedEvent: "begin_checkout",
          status: "verified" as const,
          httpStatus: 204,
          deliveryState: "endpoint_accepted" as const,
          evidence: "1x collector responded (HTTP 204)",
        },
      ],
    };
    const criticalBug = {
      code: "GA4_DUPLICATE_ADD_TO_CART",
      stage: "add_to_cart",
      url: "https://proof-preserve.example.com/products/mug",
      pixelId: "G-PROOF1234",
      severity: "critical" as const,
      detail: "GA4 fired add_to_cart 2x on a single cart click",
    };
    await updateScanRecord(createdScan.id, {
      status: "completed",
      bugCount: 1,
      summary: fullSummary,
      bugs: [criticalBug],
      proofPngUrl: null,
      domain: "proof-preserve.example.com",
    });
    const beforeProof = await getScanRecord(createdScan.id);
    assert.ok(beforeProof && beforeProof.completed_at);
    const originalCompletedAt = beforeProof.completed_at;

    // Attach Proof PNG TWICE (simulating duplicate webhook delivery -> MUST be write-once & preserve FIRST proof!)
    const firstAttach = await attachScanProofPng(createdScan.id, `/api/proof/${createdScan.id}?v=1`);
    const secondAttach = await attachScanProofPng(createdScan.id, `/api/proof/${createdScan.id}?v=2`);
    assert.equal(firstAttach.attached, true);
    assert.equal(secondAttach.attached, false, "Duplicate attachScanProofPng MUST NOT overwrite an existing proof");

    const afterProof = await getScanRecord(createdScan.id);
    assert.ok(afterProof);
    assert.equal(
      afterProof.proof_png_url,
      `/api/proof/${createdScan.id}?v=1`,
      "Repeat proof callback MUST preserve the FIRST accepted proof URL"
    );
    assert.equal(afterProof.status, "completed");
    assert.equal(afterProof.bug_count, 1, "Repeat proof PNG upload MUST NOT zero out bug_count");
    assert.equal(afterProof.bugs.length, 1, "Repeat proof PNG upload MUST NOT erase findings");
    assert.equal(afterProof.bugs[0].code, "GA4_DUPLICATE_ADD_TO_CART");
    assert.equal(afterProof.summary?.eventMatrix?.length, 4, "Repeat proof PNG upload MUST preserve all 4 eventMatrix rows");
    assert.equal(afterProof.completed_at, originalCompletedAt, "Repeat proof PNG upload MUST preserve completed_at timestamp");

    db.prepare("DELETE FROM scans WHERE id = ?").run(createdScan.id);

    // 5g. P0 Regression Gate: Monitoring Incident History (`getStoreHealthHistory`) MUST NOT close a prior checkout defect
    //     when a later scan had an unanswered (`attempted`) checkout request, and MUST close it once verified HTTP 200!
    assert.ok(creator, "Expected creator profile from grantCreatorAccessByUserId");
    const monStoreRes = await addMonitoredStore({
      user: creator,
      domain: "history-gate.example.com",
      alertEmail: "qa@example.test",
    });
    assert.ok(monStoreRes.store, `Expected monitored store created, got: ${monStoreRes.error}`);
    const monStore = monStoreRes.store;
    const scanFail = await createScanRecord({
      domain: "history-gate.example.com",
      userId: creatorUid,
      storeId: monStore.id,
    });
    await updateScanRecord(scanFail.id, {
      status: "completed",
      bugCount: 1,
      summary: { ...missingMetaAtcScan.summary!, checkoutConfirmed: true },
      bugs: [
        {
          code: "META_DUPLICATE_INITIATECHECKOUT",
          stage: "checkout",
          url: "https://history-gate.example.com/checkouts/1",
          pixelId: "123456789",
          severity: "critical",
          detail: "Meta Pixel fired InitiateCheckout 2x",
        },
      ],
      storeId: monStore.id,
      domain: "history-gate.example.com",
    });

    const scanAttempted = await createScanRecord({
      domain: "history-gate.example.com",
      userId: creatorUid,
      storeId: monStore.id,
    });
    await updateScanRecord(scanAttempted.id, {
      status: "completed",
      bugCount: 0,
      summary: {
        ...missingMetaAtcScan.summary!,
        checkoutConfirmed: true,
        eventMatrix: [
          {
            stage: "homepage",
            action: "Page load",
            destination: "Meta Pixel",
            pixelId: "123456789",
            expectedEvent: "PageView",
            status: "verified",
            httpStatus: 200,
            deliveryState: "endpoint_accepted",
            evidence: "1x collector responded (HTTP 200)",
          },
          {
            stage: "product_page",
            action: "Product page view",
            destination: "Meta Pixel",
            pixelId: "123456789",
            expectedEvent: "ViewContent",
            status: "verified",
            httpStatus: 200,
            deliveryState: "endpoint_accepted",
            evidence: "1x collector responded (HTTP 200)",
          },
          {
            stage: "add_to_cart",
            action: "Cart confirmed",
            destination: "Meta Pixel",
            pixelId: "123456789",
            expectedEvent: "AddToCart",
            status: "verified",
            httpStatus: 200,
            deliveryState: "endpoint_accepted",
            evidence: "1x collector responded (HTTP 200)",
          },
          {
            stage: "checkout",
            action: "Checkout reached",
            destination: "Meta Pixel",
            pixelId: "123456789",
            expectedEvent: "InitiateCheckout",
            status: "attempted",
            httpStatus: null,
            deliveryState: "attempted",
            evidence: "1x request sent (no HTTP response confirmed)",
          },
        ],
      },
      bugs: [],
      storeId: monStore.id,
      domain: "history-gate.example.com",
    });
    // Ensure deterministic chronological ordering between scans
    const t1 = new Date(Date.now() - 120_000).toISOString();
    const t2 = new Date(Date.now() - 60_000).toISOString();
    db.prepare("UPDATE scans SET created_at = ?, completed_at = ? WHERE id = ?").run(t1, t1, scanFail.id);
    db.prepare("UPDATE scans SET created_at = ?, completed_at = ? WHERE id = ?").run(t2, t2, scanAttempted.id);

    const histAfterAttempted = await getStoreHealthHistory(creatorUid, monStore.id);
    assert.ok(histAfterAttempted);
    const openInc = histAfterAttempted.incidents.find(
      (i) => i.code === "META_DUPLICATE_INITIATECHECKOUT"
    );
    assert.ok(openInc, "Expected checkout incident in monitoring history");
    assert.equal(
      openInc.status,
      "active",
      "Unanswered checkout request MUST keep monitoring incident ACTIVE (never resolved!)"
    );
    assert.equal(openInc.resolvedAt, null);

    // Now add a scan with terminal HTTP 200 verified checkout -> incident MUST resolve!
    const scanVerified = await createScanRecord({
      domain: "history-gate.example.com",
      userId: creatorUid,
      storeId: monStore.id,
    });
    await updateScanRecord(scanVerified.id, {
      status: "completed",
      bugCount: 0,
      summary: {
        ...missingMetaAtcScan.summary!,
        checkoutConfirmed: true,
        eventMatrix: [
          {
            stage: "homepage",
            action: "Page load",
            destination: "Meta Pixel",
            pixelId: "123456789",
            expectedEvent: "PageView",
            status: "verified",
            httpStatus: 200,
            deliveryState: "endpoint_accepted",
            evidence: "1x collector responded (HTTP 200)",
          },
          {
            stage: "product_page",
            action: "Product page view",
            destination: "Meta Pixel",
            pixelId: "123456789",
            expectedEvent: "ViewContent",
            status: "verified",
            httpStatus: 200,
            deliveryState: "endpoint_accepted",
            evidence: "1x collector responded (HTTP 200)",
          },
          {
            stage: "add_to_cart",
            action: "Cart confirmed",
            destination: "Meta Pixel",
            pixelId: "123456789",
            expectedEvent: "AddToCart",
            status: "verified",
            httpStatus: 200,
            deliveryState: "endpoint_accepted",
            evidence: "1x collector responded (HTTP 200)",
          },
          {
            stage: "checkout",
            action: "Checkout reached",
            destination: "Meta Pixel",
            pixelId: "123456789",
            expectedEvent: "InitiateCheckout",
            status: "verified",
            httpStatus: 200,
            deliveryState: "endpoint_accepted",
            evidence: "1x collector responded (HTTP 200)",
          },
        ],
      },
      bugs: [],
      storeId: monStore.id,
      domain: "history-gate.example.com",
    });
    const t3 = new Date().toISOString();
    db.prepare("UPDATE scans SET created_at = ?, completed_at = ? WHERE id = ?").run(t3, t3, scanVerified.id);

    const histAfterVerified = await getStoreHealthHistory(creatorUid, monStore.id);
    const resolvedInc = histAfterVerified?.incidents.find(
      (i) => i.code === "META_DUPLICATE_INITIATECHECKOUT"
    );
    assert.equal(resolvedInc?.status, "resolved", "Verified HTTP 200 checkout scan MUST resolve incident");
    assert.ok(resolvedInc?.resolvedAt);

    db.prepare("DELETE FROM scans WHERE store_id = ?").run(monStore.id);
    db.prepare("DELETE FROM stores WHERE id = ?").run(monStore.id);

    // 5h. P0 Idempotent Completion Guard: late failed callback OR duplicate completed callback MUST preserve report, PNG & completed_at!
    const idempScan = await createScanRecord({
      domain: "idemp.example.com",
      userId: uid,
      targetUrl: "https://idemp.example.com/products/mug?preview_theme_id=987654",
    });
    assert.equal(
      idempScan.summary?.targetUrl,
      "https://idemp.example.com/products/mug?preview_theme_id=987654",
      "createScanRecord MUST persist exact targetUrl at creation"
    );
    assert.equal(idempScan.summary?.isPreviewUrl, true);

    const firstComplete = await updateScanRecord(idempScan.id, {
      status: "completed",
      bugCount: 1,
      summary: {
        ...fullSummary,
        targetUrl: "https://idemp.example.com/products/mug?preview_theme_id=987654",
        isPreviewUrl: true,
        productUrl: "https://idemp.example.com/products/mug?preview_theme_id=987654",
      },
      bugs: [
        {
          ...criticalBug,
          url: "https://idemp.example.com/products/mug?preview_theme_id=987654",
        },
      ],
      proofPngUrl: `/api/proof/${idempScan.id}.png`,
      domain: "idemp.example.com",
    });
    assert.equal(firstComplete.applied, true);
    const accepted = await getScanRecord(idempScan.id);
    assert.ok(accepted && accepted.completed_at);

    // Late `failed` callback -> MUST NOT overwrite completed report!
    const lateFail = await updateScanRecord(idempScan.id, {
      status: "failed",
      errorMessage: "Delayed timeout",
      domain: "idemp.example.com",
    });
    assert.equal(lateFail.applied, false);
    // Duplicate `completed` callback with null proofPngUrl -> MUST NOT erase proof_png_url or change completed_at!
    const dupComplete = await updateScanRecord(idempScan.id, {
      status: "completed",
      bugCount: 0,
      summary: null,
      bugs: [],
      proofPngUrl: null,
      domain: "idemp.example.com",
    });
    assert.equal(dupComplete.applied, false);
    const afterLate = await getScanRecord(idempScan.id);
    assert.equal(afterLate?.status, "completed");
    assert.equal(afterLate?.bug_count, 1);
    assert.equal(afterLate?.proof_png_url, `/api/proof/${idempScan.id}.png`);
    assert.equal(afterLate?.completed_at, accepted.completed_at);
    assert.equal(afterLate?.summary?.eventMatrix?.length, 4);

    // 5i. P1 Private Preview Access, Redaction & Target Comparability Gate
    assert.equal(canAccessScanReport(accepted, null, null), false, "Owner draft preview report MUST be private by default");
    assert.equal(canAccessScanReport(accepted, uid, null), true);
    assert.equal(canAccessScanReport(accepted, null, createReportShareToken(accepted.id)), true);
    const pubDto = toPublicScanDto(accepted, null);
    assert.ok(
      !String(pubDto.summary?.targetUrl || "").includes("preview_theme_id"),
      "Non-owner DTO MUST redact preview_theme_id query param"
    );
    assert.ok(!String(pubDto.bugs[0]?.url || "").includes("preview_theme_id"));

    const liveRetestMismatch: ScanRecord = {
      ...accepted,
      id: "rpt_live_mismatch",
      bug_count: 0,
      bugs: [],
      summary: {
        ...fullSummary,
        targetUrl: "https://idemp.example.com/",
        isPreviewUrl: false,
      },
    };
    const cmpIncomp = compareRetestAgainstBaseline(accepted, liveRetestMismatch);
    assert.equal(cmpIncomp.status, "inconclusive", "Retesting live homepage against draft preview MUST NOT resolve Fix Receipt");
    assert.ok(cmpIncomp.incomparableReason);
    db.prepare("DELETE FROM scans WHERE id = ?").run(idempScan.id);

    // 5j. P1 Recovery Gates: checkout COLLECTOR_HTTP_ERROR & per-property GA4_CONSENT_STUCK_DENIED + Weekly Cart-Only Separation
    const fpWithStage = computeCriticalFingerprint([
      {
        code: "COLLECTOR_HTTP_ERROR",
        stage: "checkout",
        pixelId: "G-CO50200",
        url: "https://shop.example.com/checkout",
        severity: "critical",
        detail: "502 on checkout",
      },
    ]);
    assert.ok(fpWithStage.includes("@checkout"));
    assert.equal(
      didRetestVerifyBugStage(retestSkippedCheckout, {
        code: "COLLECTOR_HTTP_ERROR",
        stage: "checkout",
        pixelId: "G-TEST1234",
        url: "",
        severity: "critical",
        detail: "502 on checkout",
      }),
      false,
      "Checkout COLLECTOR_HTTP_ERROR MUST NOT resolve when checkout was skipped!"
    );

    const consentNoStateScan: ScanRecord = {
      ...retestWithCheckout,
      id: "rpt_cmp_nostate",
      summary: {
        ...missingMetaAtcScan.summary!,
        consentAccepted: "#onetrust-accept-btn-handler",
        propertyConsentStates: [],
      },
    };
    assert.equal(
      didRetestVerifyBugStage(consentNoStateScan, {
        code: "GA4_CONSENT_STUCK_DENIED",
        stage: "homepage",
        pixelId: "G-TEST1234",
        url: "",
        severity: "critical",
        detail: "stuck denied",
      }),
      false,
      "GA4_CONSENT_STUCK_DENIED MUST NOT resolve without fresh `granted` consent state for that GA4 property!"
    );
    const consentGrantedScan: ScanRecord = {
      ...consentNoStateScan,
      summary: {
        ...consentNoStateScan.summary!,
        propertyConsentStates: [
          { pixelId: "G-TEST1234", preState: null, postState: null, status: "granted" },
        ],
      },
    };
    assert.equal(
      didRetestVerifyBugStage(consentGrantedScan, {
        code: "GA4_CONSENT_STUCK_DENIED",
        stage: "homepage",
        pixelId: "G-TEST1234",
        url: "",
        severity: "critical",
        detail: "stuck denied",
      }),
      true
    );

    // Weekly summary MUST count cart-only pass separately from full-journey passes
    const weeklyStoreRes = await addMonitoredStore({
      user: creator,
      domain: "weekly-cart.example.com",
      alertEmail: "qa@example.test",
    });
    const weeklyStore = weeklyStoreRes.store!;
    const cartOnlyScan = await createScanRecord({
      domain: "weekly-cart.example.com",
      userId: creatorUid,
      storeId: weeklyStore.id,
    });
    await updateScanRecord(cartOnlyScan.id, {
      status: "completed",
      bugCount: 0,
      summary: {
        ...missingMetaAtcScan.summary!,
        checkoutConfirmed: false,
        eventMatrix: [
          { stage: "homepage", action: "Page load", destination: "GA4", pixelId: "G-TEST1234", expectedEvent: "page_view", status: "verified", httpStatus: 204, deliveryState: "endpoint_accepted", evidence: "ok" },
          { stage: "product_page", action: "Product", destination: "GA4", pixelId: "G-TEST1234", expectedEvent: "view_item", status: "verified", httpStatus: 204, deliveryState: "endpoint_accepted", evidence: "ok" },
          { stage: "add_to_cart", action: "Cart", destination: "GA4", pixelId: "G-TEST1234", expectedEvent: "add_to_cart", status: "verified", httpStatus: 204, deliveryState: "endpoint_accepted", evidence: "ok" },
        ],
      },
      bugs: [],
      storeId: weeklyStore.id,
      domain: "weekly-cart.example.com",
    });
    const weeklyHist = await getStoreHealthHistory(creatorUid, weeklyStore.id);
    assert.equal(weeklyHist?.metrics7d.fullFunnelPasses, 0, "Cart-only pass MUST NOT count as full-journey pass");
    assert.equal(weeklyHist?.metrics7d.cartOnlyPasses, 1);
    assert.ok(!String(weeklyHist?.weeklySummaryText || "").includes("4/4 funnel passes: 1/1"));
    db.prepare("DELETE FROM scans WHERE store_id = ?").run(weeklyStore.id);
    db.prepare("DELETE FROM stores WHERE id = ?").run(weeklyStore.id);

    // 5k. P0 Private Proof Access Route Gate + Private Storage DTO Normalization
    const privScan = await createScanRecord({
      domain: "private-proof.example.com",
      userId: uid,
      targetUrl: "https://private-proof.example.com/products/kettle?preview_theme_id=554433",
    });
    const fakePng1 = Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      Buffer.alloc(48, 0x11),
    ]);
    const fakePng2 = Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      Buffer.alloc(48, 0x22),
    ]);
    const localProofPath = path.resolve(process.cwd(), ".data/proofs", `${privScan.id}.png`);
    const prevWebhookSecret = process.env.SCANNER_WEBHOOK_SECRET;
    process.env.SCANNER_WEBHOOK_SECRET = "qa_webhook_secret_123";
    const signBody = (obj: Record<string, unknown>) => {
      const raw = JSON.stringify(obj);
      const sig = crypto
        .createHmac("sha256", process.env.SCANNER_WEBHOOK_SECRET!)
        .update(raw)
        .digest("hex");
      return { raw, sig };
    };

    try {
      // 5l-1. Webhook MUST reject Phase-2 proofOnly before Phase-1 report is accepted as completed (HTTP 409)
      const prematurePayload = signBody({
        scanId: privScan.id,
        domain: "private-proof.example.com",
        proofOnly: true,
        proofPngBase64: fakePng1.toString("base64"),
      });
      const prematureRes = await postScanResultWebhook(
        new Request("http://localhost/api/webhooks/scan-result", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "x-pixelwarden-signature": prematurePayload.sig,
          },
          body: prematurePayload.raw,
        })
      );
      assert.equal(prematureRes.status, 409, "proofOnly BEFORE Phase-1 completion MUST return HTTP 409");
      assert.equal(fs.existsSync(localProofPath), false, "Rejected premature proof MUST NOT write a file");

      // 5l-2. Phase-1 report acceptance returns completedAt revision
      const phase1Body = signBody({
        scanId: privScan.id,
        domain: "private-proof.example.com",
        status: "completed",
        bugs: [],
        warnings: [],
        summary: {
          ...fullSummary,
          targetUrl: "https://private-proof.example.com/products/kettle?preview_theme_id=554433",
          isPreviewUrl: true,
          productUrl: "https://private-proof.example.com/products/kettle?preview_theme_id=554433",
        },
      });
      const phase1Res = await postScanResultWebhook(
        new Request("http://localhost/api/webhooks/scan-result", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "x-pixelwarden-signature": phase1Body.sig,
          },
          body: phase1Body.raw,
        })
      );
      assert.equal(phase1Res.status, 200);
      const phase1Json = await phase1Res.json();
      assert.ok(phase1Json.completedAt, "Phase-1 response MUST return accepted completedAt revision");

      // 5l-3. Phase-2 proofOnly with wrong revision MUST return HTTP 409
      const badRevBody = signBody({
        scanId: privScan.id,
        domain: "private-proof.example.com",
        proofOnly: true,
        completedAt: "1999-01-01T00:00:00.000Z",
        proofPngBase64: fakePng2.toString("base64"),
      });
      const badRevRes = await postScanResultWebhook(
        new Request("http://localhost/api/webhooks/scan-result", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "x-pixelwarden-signature": badRevBody.sig,
          },
          body: badRevBody.raw,
        })
      );
      assert.equal(badRevRes.status, 409, "Stale proofOnly revision MUST return HTTP 409");

      // 5l-4. First valid Phase-2 proofOnly writes PNG #1; second duplicate proofOnly with PNG #2 MUST preserve PNG #1!
      const p2First = signBody({
        scanId: privScan.id,
        domain: "private-proof.example.com",
        proofOnly: true,
        completedAt: phase1Json.completedAt,
        proofPngBase64: fakePng1.toString("base64"),
      });
      const p2FirstRes = await postScanResultWebhook(
        new Request("http://localhost/api/webhooks/scan-result", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "x-pixelwarden-signature": p2First.sig,
          },
          body: p2First.raw,
        })
      );
      assert.equal(p2FirstRes.status, 200);
      assert.ok(fs.existsSync(localProofPath));
      assert.deepEqual(fs.readFileSync(localProofPath), fakePng1);

      const p2Second = signBody({
        scanId: privScan.id,
        domain: "private-proof.example.com",
        proofOnly: true,
        completedAt: phase1Json.completedAt,
        proofPngBase64: fakePng2.toString("base64"),
      });
      const p2SecondRes = await postScanResultWebhook(
        new Request("http://localhost/api/webhooks/scan-result", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "x-pixelwarden-signature": p2Second.sig,
          },
          body: p2Second.raw,
        })
      );
      assert.equal(p2SecondRes.status, 200);
      const p2SecondJson = await p2SecondRes.json();
      assert.equal(p2SecondJson.duplicate, true);
      assert.deepEqual(
        fs.readFileSync(localProofPath),
        fakePng1,
        "Duplicate proofOnly callback MUST preserve the FIRST accepted PNG bytes on disk"
      );

      // 5k. Verify ACTUAL /api/proofs/[id] GET handler blocks signed-out access to private proof with HTTP 403!
      const unauthProofRes = await getProofRoute(
        new Request(`http://localhost/api/proofs/${privScan.id}`),
        { params: Promise.resolve({ id: privScan.id }) }
      );
      assert.equal(unauthProofRes.status, 403, "Signed-out request for private proof PNG MUST return HTTP 403");
      assert.match(unauthProofRes.headers.get("cache-control") || "", /private,\s*no-store/i);

      const badShareProofRes = await getProofRoute(
        new Request(`http://localhost/api/proofs/${privScan.id}?share=invalidtoken123`),
        { params: Promise.resolve({ id: privScan.id }) }
      );
      assert.equal(badShareProofRes.status, 403, "Invalid share token for private proof PNG MUST return HTTP 403");

      const validShare = createReportShareToken(privScan.id);
      const validShareProofRes = await getProofRoute(
        new Request(`http://localhost/api/proofs/${privScan.id}?share=${validShare}`),
        { params: Promise.resolve({ id: privScan.id }) }
      );
      assert.equal(validShareProofRes.status, 200, "Valid signed share token MUST download private proof PNG");
      assert.equal(validShareProofRes.headers.get("content-type"), "image/png");
      assert.match(validShareProofRes.headers.get("cache-control") || "", /private,\s*no-store/i);

      // Verify toPublicScanDto NEVER exposes raw Supabase or `private:` storage URLs (owner OR non-owner)
      const privateLocatorScan: ScanRecord = {
        ...(await getScanRecord(privScan.id))!,
        proof_png_url: `private:pixelwarden-private-proofs/${privScan.id}.png`,
      };
      assert.equal(toPublicScanDto(privateLocatorScan, uid).proof_png_url, `/api/proofs/${privScan.id}`);
      assert.equal(toPublicScanDto(privateLocatorScan, null).proof_png_url, `/api/proofs/${privScan.id}`);
    } finally {
      if (prevWebhookSecret === undefined) {
        delete process.env.SCANNER_WEBHOOK_SECRET;
      } else {
        process.env.SCANNER_WEBHOOK_SECRET = prevWebhookSecret;
      }
      if (fs.existsSync(localProofPath)) fs.unlinkSync(localProofPath);
      db.prepare("DELETE FROM scans WHERE id = ?").run(privScan.id);
    }

    // 5m. P1 Strict Fix Receipt Positive Match (auto-selected different product OR missing preview_theme_id) + Distinct Checkout States
    const baselineProductA: ScanRecord = {
      ...baselineCheckoutBug,
      id: "rpt_base_prod_a",
      summary: {
        ...missingMetaAtcScan.summary!,
        productUrl: "https://shop.example.com/products/product-a",
        checkoutConfirmed: true,
      },
    };
    const retestDifferentProductB: ScanRecord = {
      ...retestWithCheckout,
      id: "rpt_retest_prod_b",
      summary: {
        ...missingMetaAtcScan.summary!,
        productUrl: "https://shop.example.com/products/product-b",
        checkoutConfirmed: true,
      },
    };
    const cmpDiffProduct = compareRetestAgainstBaseline(baselineProductA, retestDifferentProductB);
    assert.equal(
      cmpDiffProduct.status,
      "inconclusive",
      "Retest that auto-selected a different product MUST NOT resolve baseline Fix Receipt"
    );
    assert.match(cmpDiffProduct.incomparableReason || "", /product-b.*product-a/i);

    const baselineWithThemeId: ScanRecord = {
      ...baselineProductA,
      id: "rpt_base_theme",
      summary: {
        ...baselineProductA.summary!,
        targetUrl: "https://shop.example.com/?preview_theme_id=777888",
        isPreviewUrl: true,
      },
    };
    const retestMissingThemeId: ScanRecord = {
      ...retestWithCheckout,
      id: "rpt_retest_missing_theme",
      summary: {
        ...baselineProductA.summary!,
        targetUrl: "https://shop.example.com/",
        isPreviewUrl: true,
      },
    };
    const cmpMissingTheme = compareRetestAgainstBaseline(baselineWithThemeId, retestMissingThemeId);
    assert.equal(
      cmpMissingTheme.status,
      "inconclusive",
      "Retest missing baseline preview_theme_id MUST NOT resolve Fix Receipt"
    );
    assert.match(cmpMissingTheme.incomparableReason || "", /missing.*preview theme ID/i);

    // Distinct checkout states: login-blocked & unavailable HTTP 200 NEVER say "wasn't tested automatically" or "FULL FUNNEL VERIFIED"!
    const loginBlockedScan: ScanRecord = {
      ...retestSkippedCheckout,
      id: "rpt_co_blocked",
      summary: {
        ...missingMetaAtcScan.summary!,
        checkoutAttempted: true,
        checkoutState: "blocked",
        checkoutConfirmed: false,
        checkoutGate: "otp_login_required",
        checkoutMethod: "Blocked by OTP / Login gate on checkout route",
      },
    };
    const covBlocked = evaluateScanCoverage(loginBlockedScan);
    assert.equal(covBlocked.verdict, "partial");
    assert.match(covBlocked.headline, /CHECKOUT BLOCKED BY LOGIN GATE/i);
    assert.ok(!/wasn't tested automatically/i.test(covBlocked.explanation));

    const unavailableCheckoutScan: ScanRecord = {
      ...retestSkippedCheckout,
      id: "rpt_co_unavail",
      summary: {
        ...missingMetaAtcScan.summary!,
        checkoutAttempted: true,
        checkoutState: "failed",
        checkoutConfirmed: false,
        checkoutBeaconObserved: true,
        checkoutHttpStatus: 200,
        checkoutMethod: "Checkout unavailable (Checkout temporarily unavailable)",
      },
    };
    const covUnavail = evaluateScanCoverage(unavailableCheckoutScan);
    assert.equal(covUnavail.verdict, "partial");
    assert.match(covUnavail.headline, /CHECKOUT FAILED TO LOAD/i);
    assert.ok(!/FULL FUNNEL VERIFIED/i.test(covUnavail.headline));

    // 5n. P0 #1 Regression Gate: Postgres `+00:00` TIMESTAMPTZ vs JS `Z` ISO string MUST match revision cleanly (NEVER 409!),
    //     and `proofError` persists `proofStatus: "failed"` independently of scan completion!
    assert.equal(
      normalizeIsoTimestamp("2026-12-29T19:01:02.123000+00:00"),
      "2026-12-29T19:01:02.123Z"
    );
    assert.equal(
      areRevisionsEqual("2026-12-29T19:01:02.123Z", "2026-12-29T19:01:02.123000+00:00"),
      true
    );
    const tzScan = await createScanRecord({
      domain: "tz-proof.example.com",
      userId: null,
      storeId: null,
    });
    const tzProofPath = path.resolve(process.cwd(), ".data/proofs", `${tzScan.id}.png`);
    const prevSecret2 = process.env.SCANNER_WEBHOOK_SECRET;
    process.env.SCANNER_WEBHOOK_SECRET = "qa_tz_secret_456";
    const sign2 = (obj: Record<string, unknown>) => {
      const raw = JSON.stringify(obj);
      const sig = crypto
        .createHmac("sha256", process.env.SCANNER_WEBHOOK_SECRET!)
        .update(raw)
        .digest("hex");
      return { raw, sig };
    };
    try {
      await updateScanRecord(tzScan.id, {
        status: "completed",
        bugCount: 0,
        summary: fullSummary,
        bugs: [],
        domain: "tz-proof.example.com",
      });
      // Force Postgres-style `+00:00` with microseconds directly into SQLite `completed_at`!
      db.prepare("UPDATE scans SET completed_at = ? WHERE id = ?").run(
        "2026-12-29T19:01:02.123000+00:00",
        tzScan.id
      );
      const zProofBody = sign2({
        scanId: tzScan.id,
        domain: "tz-proof.example.com",
        proofOnly: true,
        completedAt: "2026-12-29T19:01:02.123Z",
        proofPngBase64: fakePng1.toString("base64"),
      });
      const zProofRes = await postScanResultWebhook(
        new Request("http://localhost/api/webhooks/scan-result", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "x-pixelwarden-signature": zProofBody.sig,
          },
          body: zProofBody.raw,
        })
      );
      assert.equal(
        zProofRes.status,
        200,
        "Postgres +00:00 completed_at vs JS Z callback MUST attach cleanly (NEVER 409 revision_mismatch!)"
      );
      const tzAfter = await getScanRecord(tzScan.id);
      assert.ok(tzAfter?.proof_png_url);
      assert.equal(tzAfter?.summary?.proofStatus, "attached");

      // Separate scan verifying proofError persists proofStatus="failed" without touching completed report!
      const errProofScan = await createScanRecord({ domain: "err-proof.example.com" });
      await updateScanRecord(errProofScan.id, {
        status: "completed",
        bugCount: 1,
        summary: fullSummary,
        bugs: [criticalBug],
        domain: "err-proof.example.com",
      });
      const errBody = sign2({
        scanId: errProofScan.id,
        domain: "err-proof.example.com",
        proofOnly: true,
        proofError: "Chromium screenshot timeout",
      });
      const errRes = await postScanResultWebhook(
        new Request("http://localhost/api/webhooks/scan-result", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "x-pixelwarden-signature": errBody.sig,
          },
          body: errBody.raw,
        })
      );
      assert.equal(errRes.status, 200);
      const errAfter = await getScanRecord(errProofScan.id);
      assert.equal(errAfter?.status, "completed");
      assert.equal(errAfter?.bugs.length, 1);
      assert.equal(errAfter?.summary?.proofStatus, "failed");
      assert.match(errAfter?.summary?.proofError || "", /screenshot timeout/i);
      db.prepare("DELETE FROM scans WHERE id = ?").run(errProofScan.id);
    } finally {
      if (prevSecret2 === undefined) delete process.env.SCANNER_WEBHOOK_SECRET;
      else process.env.SCANNER_WEBHOOK_SECRET = prevSecret2;
      if (fs.existsSync(tzProofPath)) fs.unlinkSync(tzProofPath);
      db.prepare("DELETE FROM scans WHERE id = ?").run(tzScan.id);
    }

    // 5o. P0 #3a Regression Gate: Deleting a monitored store MUST keep its old reports & Proof PNGs 403 while signed out!
    const delStoreRes = await addMonitoredStore({
      user: creator,
      domain: "delete-privacy.example.com",
      alertEmail: "qa@example.test",
    });
    const delStore = delStoreRes.store!;
    const legacyStoreScan = await createScanRecord({
      domain: "delete-privacy.example.com",
      userId: creatorUid,
      storeId: delStore.id,
    });
    await updateScanRecord(legacyStoreScan.id, {
      status: "completed",
      bugCount: 1,
      summary: fullSummary,
      bugs: [criticalBug],
      proofPngUrl: `/api/proofs/${legacyStoreScan.id}`,
      storeId: delStore.id,
      domain: "delete-privacy.example.com",
    });
    // Simulate a legacy pre-patch monitored scan whose `is_private` was 0 and `summary.isPrivate` wasn't set yet!
    const legacySummaryNoFlag = { ...fullSummary };
    delete (legacySummaryNoFlag as Record<string, unknown>).isPrivate;
    db.prepare("UPDATE scans SET is_private = 0, summary_json = ? WHERE id = ?").run(
      JSON.stringify(legacySummaryNoFlag),
      legacyStoreScan.id
    );
    const delProofFile = path.resolve(process.cwd(), ".data/proofs", `${legacyStoreScan.id}.png`);
    fs.mkdirSync(path.dirname(delProofFile), { recursive: true });
    fs.writeFileSync(delProofFile, fakePng1);

    try {
      const removed = await removeMonitoredStore(creatorUid, delStore.id);
      assert.equal(removed, true);
      const afterStoreDelete = await getScanRecord(legacyStoreScan.id);
      assert.ok(afterStoreDelete);
      assert.equal(afterStoreDelete.store_id, null, "ON DELETE SET NULL clears store_id");
      assert.equal(
        isScanPrivateReport(afterStoreDelete),
        true,
        "Historical monitored scan MUST remain private after store deletion!"
      );

      // Actual HTTP routes MUST still return 403 while signed out!
      const scanAfterDelRes = await getScanRoute(
        new Request(`http://localhost/api/scans/${legacyStoreScan.id}`),
        { params: Promise.resolve({ id: legacyStoreScan.id }) }
      );
      assert.equal(
        scanAfterDelRes.status,
        403,
        "Old monitored report MUST return 403 signed-out AFTER store removal"
      );
      const proofAfterDelRes = await getProofRoute(
        new Request(`http://localhost/api/proofs/${legacyStoreScan.id}`),
        { params: Promise.resolve({ id: legacyStoreScan.id }) }
      );
      assert.equal(
        proofAfterDelRes.status,
        403,
        "Old monitored proof PNG MUST return 403 signed-out AFTER store removal"
      );

      // 5p. P0 #3b Regression Gate: Retests inherit privacy AND public scans NEVER leak a private baseline's findings!
      const inheritedRetest = await createScanRecord({
        domain: "delete-privacy.example.com",
        userId: afterStoreDelete.user_id,
        storeId: null,
        isPrivate: isScanPrivateReport(afterStoreDelete),
        retestOfScanId: afterStoreDelete.id,
      });
      await updateScanRecord(inheritedRetest.id, {
        status: "completed",
        bugCount: 0,
        summary: { ...fullSummary, checkoutConfirmed: true },
        bugs: [],
        domain: "delete-privacy.example.com",
      });
      // Signed-out WITHOUT share token -> HTTP 403!
      const unauthRetestRes = await getScanRoute(
        new Request(`http://localhost/api/scans/${inheritedRetest.id}`),
        { params: Promise.resolve({ id: inheritedRetest.id }) }
      );
      assert.equal(
        unauthRetestRes.status,
        403,
        "Retest of a private report MUST inherit privacy and return 403 without share token"
      );
      // Signed-out WITH valid retest share token -> HTTP 200 with baseline comparison!
      const retestShare = createReportShareToken(inheritedRetest.id);
      const authRetestRes = await getScanRoute(
        new Request(`http://localhost/api/scans/${inheritedRetest.id}?share=${retestShare}`),
        { params: Promise.resolve({ id: inheritedRetest.id }) }
      );
      assert.equal(authRetestRes.status, 200);
      const authRetestJson = await authRetestRes.json();
      assert.equal(authRetestJson.baselineScan?.id, afterStoreDelete.id);

      // Separate baseline authorization check: even if a PUBLIC scan links to a private baseline,
      // signed-out callers MUST receive baselineScan=null & retestComparison=null (ZERO baseline leakage!)
      const publicLinkedScan = await createScanRecord({
        domain: "delete-privacy.example.com",
        userId: null,
        storeId: null,
        isPrivate: false,
        retestOfScanId: afterStoreDelete.id,
      });
      await updateScanRecord(publicLinkedScan.id, {
        status: "completed",
        bugCount: 0,
        summary: fullSummary,
        bugs: [],
        domain: "delete-privacy.example.com",
      });
      assert.equal(
        canAccessBaselineForRetest(publicLinkedScan, afterStoreDelete, null, null),
        false
      );
      const pubLinkedRes = await getScanRoute(
        new Request(`http://localhost/api/scans/${publicLinkedScan.id}`),
        { params: Promise.resolve({ id: publicLinkedScan.id }) }
      );
      assert.equal(pubLinkedRes.status, 200);
      const pubLinkedJson = await pubLinkedRes.json();
      assert.equal(
        pubLinkedJson.baselineScan,
        null,
        "Public report referencing a private baseline MUST NEVER expose baselineScan findings!"
      );
      assert.equal(pubLinkedJson.retestComparison, null);

      db.prepare("DELETE FROM scans WHERE id IN (?, ?)").run(
        inheritedRetest.id,
        publicLinkedScan.id
      );
    } finally {
      if (fs.existsSync(delProofFile)) fs.unlinkSync(delProofFile);
      db.prepare("DELETE FROM scans WHERE id = ?").run(legacyStoreScan.id);
      db.prepare("DELETE FROM stores WHERE id = ?").run(delStore.id);
    }

    // 5q. P0 Regression Gate: Failed private retest MUST stay strictly private (403 signed-out) — failure NEVER clears privacy!
    const failedPrivRetest = await createScanRecord({
      domain: "fail-priv.example.com",
      userId: creatorUid,
      triggeredByUserId: uid,
      storeId: null,
      isPrivate: true,
    });
    await updateScanRecord(failedPrivRetest.id, {
      status: "failed",
      errorMessage: "Simulated scanner timeout",
      domain: "fail-priv.example.com",
    });
    const failedAfter = await getScanRecord(failedPrivRetest.id);
    assert.ok(failedAfter);
    assert.equal(failedAfter.status, "failed");
    assert.equal(failedAfter.is_private, true, "Failed private retest MUST preserve is_private=true");
    assert.equal(failedAfter.summary?.isPrivate, true, "Failure callback MUST NOT clear summary.isPrivate");
    const unauthFailedRes = await getScanRoute(
      new Request(`http://localhost/api/scans/${failedPrivRetest.id}`),
      { params: Promise.resolve({ id: failedPrivRetest.id }) }
    );
    assert.equal(
      unauthFailedRes.status,
      403,
      "Failed private retest MUST return HTTP 403 signed-out (NEVER 200!)"
    );
    // 5t. P1 Retest Ownership Preservation: Original workspace owner keeps ownership & access; signed-in launcher cannot steal it!
    assert.equal(failedAfter.user_id, creatorUid, "Workspace owner MUST remain owner of shared retest");
    assert.equal(failedAfter.summary?.triggeredByUserId, uid, "Signed-in launcher MUST be tracked separately");
    assert.equal(
      canAccessScanReport(failedAfter, creatorUid, null),
      true,
      "Original workspace owner MUST get 200 on shared retest WITHOUT needing share link"
    );
    assert.equal(
      canAccessScanReport(failedAfter, uid, null),
      false,
      "Signed-in client who launched shared retest MUST NOT steal ownership (requires share link)"
    );
    assert.equal(
      canAccessScanReport(failedAfter, uid, createReportShareToken(failedAfter.id)),
      true,
      "Signed-in client CAN view shared retest via its explicit share token"
    );
    db.prepare("DELETE FROM scans WHERE id = ?").run(failedPrivRetest.id);

    // 5r. P0 Durable Legacy Proof Cleanup Tracking & Retry After Simulated Deletion Outage!
    const publicBucket = new Map<string, Buffer>([["rpt_mig_outage.png", fakePng1]]);
    const privateBucket = new Map<string, Buffer>();
    let simulateDeleteOutage = true;
    const migScanState: ScanRecord = {
      id: "rpt_mig_outage",
      store_id: "st_1",
      user_id: creatorUid,
      is_private: true,
      domain: "legacy-mig.example.com",
      status: "completed",
      bug_count: 0,
      summary: { ...fullSummary, isPrivate: true },
      bugs: [],
      proof_png_url: "https://proj.supabase.co/storage/v1/object/public/pixelwarden-proofs/rpt_mig_outage.png",
      error_message: null,
      created_at: now,
      completed_at: now,
    };
    const mockAdapter = {
      downloadPublic: async (obj: string) => publicBucket.get(obj) || null,
      uploadPrivate: async (obj: string, buf: Buffer) => {
        privateBucket.set(obj, buf);
        return { ok: true };
      },
      removePublic: async (obj: string) => {
        if (simulateDeleteOutage) return { ok: false, error: "503 Storage Delete Outage" };
        publicBucket.delete(obj);
        return { ok: true };
      },
      updateScanProofState: async (
        _id: string,
        patch: { proofPngUrl?: string; pendingPublicProofCleanup: string | null }
      ) => {
        if (patch.proofPngUrl) migScanState.proof_png_url = patch.proofPngUrl;
        migScanState.summary = {
          ...(migScanState.summary!),
          pendingPublicProofCleanup: patch.pendingPublicProofCleanup,
        };
        return { ok: true };
      },
    };
    // Attempt 1 during deletion outage: switches to private bucket, keeps durable cleanup tombstone!
    const mig1 = await migrateLegacyPrivateProofWithAdapter(migScanState, mockAdapter);
    assert.equal(mig1.migrated, true);
    assert.equal(mig1.publicDeleted, false);
    assert.equal(mig1.pendingCleanup, "rpt_mig_outage.png");
    assert.equal(migScanState.proof_png_url, "private:pixelwarden-private-proofs/rpt_mig_outage.png");
    assert.equal(migScanState.summary?.pendingPublicProofCleanup, "rpt_mig_outage.png");
    assert.equal(publicBucket.has("rpt_mig_outage.png"), true, "Simulated outage left public copy intact");

    // Attempt 2 after outage recovers (next authorized read): retries deletion & clears tombstone!
    simulateDeleteOutage = false;
    const mig2 = await migrateLegacyPrivateProofWithAdapter(migScanState, mockAdapter);
    assert.equal(mig2.publicDeleted, true, "Next read MUST retry pending public deletion until confirmed");
    assert.equal(mig2.pendingCleanup, null);
    assert.equal(migScanState.summary?.pendingPublicProofCleanup, null);
    assert.equal(publicBucket.has("rpt_mig_outage.png"), false, "Public object MUST now be deleted");
    assert.equal(privateBucket.has("rpt_mig_outage.png"), true);

    // 5s. P1 Purchase Reconciliation Strict Order & Dual Browser+Server Meta CAPI Deduplication!
    const reconStoreRes = await addMonitoredStore({
      user: creator,
      domain: "recon-strict.example.com",
      alertEmail: "qa@example.test",
    });
    const reconStore = reconStoreRes.store!;
    try {
      // Browser-only Meta event_id with ZERO server event_id MUST NOT count as verified Meta CAPI deduplication!
      await recordTelemetryEvent({
        storeId: reconStore.id,
        userId: creatorUid,
        eventKind: "checkout_pixel",
        orderRef: "55001122",
        valueAmount: 149,
        currency: "USD",
        hasGa4Purchase: false,
        hasMetaPurchase: true,
        metaBrowserEventId: "evt_order_55001122",
        metaServerEventId: null,
      });
      await recordTelemetryEvent({
        storeId: reconStore.id,
        userId: creatorUid,
        eventKind: "shopify_order",
        orderRef: "55001122",
        valueAmount: 149,
        currency: "USD",
        metaServerEventId: null,
      });
      const reconBrowserOnly = await getStorePurchaseReconciliation(creatorUid, reconStore.id);
      assert.ok(reconBrowserOnly);
      assert.equal(reconBrowserOnly.matchedOrdersCount, 1);
      assert.equal(reconBrowserOnly.ga4PurchaseCount, 0);
      assert.equal(
        reconBrowserOnly.metaEventIdPairedCount,
        0,
        "Browser-only event_id without matching server CAPI event_id MUST NOT count as verified Meta CAPI dedup"
      );
      assert.equal(reconBrowserOnly.recentOrders[0]?.hasMetaEventId, false);
      assert.equal(reconBrowserOnly.recentOrders[0]?.metaBrowserEventId, "evt_order_55001122");

      // Now deliver matching server CAPI event_id on the SAME order -> NOW counts as verified dedup!
      await recordTelemetryEvent({
        storeId: reconStore.id,
        userId: creatorUid,
        eventKind: "shopify_order",
        orderRef: "55001122",
        valueAmount: 149,
        currency: "USD",
        metaServerEventId: "evt_order_55001122",
      });
      const reconPaired = await getStorePurchaseReconciliation(creatorUid, reconStore.id);
      assert.equal(
        reconPaired?.metaEventIdPairedCount,
        1,
        "Matching browser + server Meta event IDs for the exact order MUST verify CAPI dedup"
      );
      assert.equal(reconPaired?.recentOrders[0]?.hasMetaEventId, true);

      // 5w. P1 Purchase Reconciliation HTTP 500 rejection, opaque separation, late-arriving evidence & 301-order full-window DB aggregation!
      const ingestToken = deriveStoreIngestToken(reconStore.id);
      const collectUrl = "http://localhost/api/telemetry/collect";

      // (a) HTTP 500 failed GA4 & Meta hits MUST NOT count as accepted purchases or browser event IDs
      const failed500Res = await postTelemetryCollect(
        new Request(collectUrl, {
          method: "POST",
          headers: { "Content-Type": "application/json", "x-forwarded-for": "10.0.50.1" },
          body: JSON.stringify({
            storeId: reconStore.id,
            token: ingestToken,
            orderRef: "990001",
            value: 199,
            currency: "USD",
            ga4DeliveryStatus: "failed",
            metaDeliveryStatus: "failed",
            hasGa4Purchase: true,
            hasMetaPurchase: true,
            metaBrowserEventId: "eid_http_500_must_reject",
          }),
        })
      );
      assert.equal(failed500Res.status, 201);

      // (b) Opaque `observed` requests (responseStatus === 0) MUST NOT count as accepted delivery
      const observedOnlyRes = await postTelemetryCollect(
        new Request(collectUrl, {
          method: "POST",
          headers: { "Content-Type": "application/json", "x-forwarded-for": "10.0.50.2" },
          body: JSON.stringify({
            storeId: reconStore.id,
            token: ingestToken,
            orderRef: "990002",
            value: 89,
            currency: "USD",
            ga4DeliveryStatus: "observed",
            metaDeliveryStatus: "observed",
            hasGa4Purchase: true,
            hasMetaPurchase: true,
            metaBrowserEventId: "eid_opaque_must_not_certify",
          }),
        })
      );
      assert.equal(observedOnlyRes.status, 201);

      const reconAfterFailed = await getStorePurchaseReconciliation(creatorUid, reconStore.id);
      const row990001 = reconAfterFailed?.recentOrders.find((r) => r.orderRef === "990001");
      const row990002 = reconAfterFailed?.recentOrders.find((r) => r.orderRef === "990002");
      assert.equal(row990001?.hasGa4Purchase, false, "HTTP 500 GA4 request MUST NOT count as purchase");
      assert.equal(row990001?.hasMetaPurchase, false, "HTTP 500 Meta request MUST NOT count as purchase");
      assert.equal(row990001?.metaBrowserEventId, null, "HTTP 500 Meta request MUST NOT store browser event_id");
      assert.equal(row990002?.hasGa4Purchase, false, "Opaque observed GA4 request MUST stay separated from accepted");
      assert.equal(row990002?.hasMetaPurchase, false, "Opaque observed Meta request MUST stay separated from accepted");
      assert.equal(row990002?.metaBrowserEventId, null);

      // (c) Late-arriving accepted GA4 & Meta hits AFTER initial checkout_completed flush MUST merge cleanly!
      const lateAcceptRes = await postTelemetryCollect(
        new Request(collectUrl, {
          method: "POST",
          headers: { "Content-Type": "application/json", "x-forwarded-for": "10.0.50.3" },
          body: JSON.stringify({
            storeId: reconStore.id,
            token: ingestToken,
            orderRef: "990001",
            value: 199,
            currency: "USD",
            ga4DeliveryStatus: "accepted",
            metaDeliveryStatus: "accepted",
            hasGa4Purchase: true,
            hasMetaPurchase: true,
            metaBrowserEventId: "eid_late_990001",
          }),
        })
      );
      assert.equal(lateAcceptRes.status, 201);
      const reconAfterLate = await getStorePurchaseReconciliation(creatorUid, reconStore.id);
      const row990001Late = reconAfterLate?.recentOrders.find((r) => r.orderRef === "990001");
      assert.equal(row990001Late?.hasGa4Purchase, true, "Late-arriving accepted GA4 purchase MUST update order");
      assert.equal(row990001Late?.hasMetaPurchase, true, "Late-arriving accepted Meta purchase MUST update order");
      assert.equal(row990001Late?.metaBrowserEventId, "eid_late_990001");

      // (d) Verify the generated Custom Pixel snippet in a live VM:
      //     - Rejects HTTP 500 resource entries
      //     - Captures late-arriving HTTP 204 entries via PerformanceObserver AFTER checkout_completed!
      const reconRouteSrc = fs.readFileSync(
        path.resolve(process.cwd(), "src/app/api/stores/[id]/reconciliation/route.ts"),
        "utf8"
      );
      const snippetMatch = reconRouteSrc.match(/const customPixelSnippet = `([\s\S]*?)`;/);
      assert.ok(snippetMatch, "Custom pixel snippet template must exist");
      const renderedSnippet = snippetMatch[1]
        .replace(/\\\\/g, "\\")
        .replace(/\$\{collectUrl\}/g, collectUrl)
        .replace(/\$\{stats\.storeId\}/g, reconStore.id)
        .replace(/\$\{stats\.ingestToken\}/g, ingestToken);
      type MockPerfObserverCb = (list: {
        getEntries: () => Array<{ name: string; responseStatus: number }>;
      }) => void;
      const sentPayloads: Array<Record<string, unknown>> = [];
      let subscribedCb: ((ev: unknown) => void) | null = null;
      let observerCb: MockPerfObserverCb | null = null;
      const initialPerfEntries = [
        {
          name: "https://www.google-analytics.com/g/collect?v=2&en=purchase&ep.transaction_id=777123",
          responseStatus: 500,
        },
        {
          name: "https://www.facebook.com/tr?ev=Purchase&cd[order_id]=777123&eid=eid_fail_500",
          responseStatus: 500,
        },
      ];
      class MockPerformanceObserver {
        cb: MockPerfObserverCb;
        constructor(cb: MockPerfObserverCb) {
          this.cb = cb;
          observerCb = cb;
        }
        observe() {}
        disconnect() {}
      }
      vm.runInNewContext(renderedSnippet, {
        URL,
        analytics: {
          subscribe: (_evt: string, cb: (ev: unknown) => void) => {
            subscribedCb = cb;
          },
        },
        performance: {
          getEntriesByType: () => initialPerfEntries,
        },
        PerformanceObserver: MockPerformanceObserver,
        setTimeout: () => 0,
        fetch: async (_u: string, init: { body?: string }) => {
          sentPayloads.push(JSON.parse(String(init?.body || "{}")));
          return { ok: true };
        },
      });
      assert.ok(subscribedCb);
      (subscribedCb as (ev: unknown) => void)({
        data: { checkout: { order: { id: "gid://shopify/Order/777123" }, totalPrice: { amount: 250, currencyCode: "USD" } } },
      });
      assert.equal(sentPayloads.length, 1);
      assert.equal(sentPayloads[0].ga4DeliveryStatus, "failed");
      assert.equal(sentPayloads[0].metaDeliveryStatus, "failed");
      assert.equal(sentPayloads[0].hasGa4Purchase, false, "Snippet MUST NOT count HTTP 500 GA4 hit");
      assert.equal(sentPayloads[0].hasMetaPurchase, false, "Snippet MUST NOT count HTTP 500 Meta hit");
      assert.equal(sentPayloads[0].metaBrowserEventId, null);

      // Simulate late-arriving HTTP 204 purchase beacons AFTER checkout_completed!
      const activeObserver = observerCb as MockPerfObserverCb | null;
      assert.ok(activeObserver);
      activeObserver({
        getEntries: () => [
          {
            name: "https://www.google-analytics.com/g/collect?v=2&en=purchase&ep.transaction_id=777123",
            responseStatus: 204,
          },
          {
            name: "https://www.facebook.com/tr?ev=Purchase&cd[order_id]=777123&eid=eid_late_204",
            responseStatus: 200,
          },
        ],
      });
      assert.equal(sentPayloads.length, 2, "Snippet MUST flush late-arriving accepted evidence");
      assert.equal(sentPayloads[1].ga4DeliveryStatus, "accepted");
      assert.equal(sentPayloads[1].metaDeliveryStatus, "accepted");
      assert.equal(sentPayloads[1].hasGa4Purchase, true);
      assert.equal(sentPayloads[1].hasMetaPurchase, true);
      assert.equal(sentPayloads[1].metaBrowserEventId, "eid_late_204");

      // (e) Full-window DB aggregation: 301 orders + 250 pixels = 551 rows (> old 500-row limit!)
      //     MUST report 301 orders, 250 matched (83%), NEVER 250/250 (100%)!
      db.prepare("DELETE FROM telemetry_events WHERE store_id = ?").run(reconStore.id);
      const bulkInsert = db.prepare(
        `INSERT INTO telemetry_events
          (id, store_id, user_id, event_kind, order_ref, value_amount, currency, has_ga4_purchase, has_meta_purchase, has_meta_event_id, meta_browser_event_id, meta_server_event_id, recorded_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      );
      const bulkNow = new Date().toISOString();
      db.exec("BEGIN");
      try {
        for (let i = 1; i <= 301; i++) {
          const ref = `bulk_${String(i).padStart(4, "0")}`;
          bulkInsert.run(`tel_o_${i}`, reconStore.id, creatorUid, "shopify_order", ref, 50, "USD", 0, 0, 0, null, null, bulkNow);
          if (i <= 250) {
            bulkInsert.run(`tel_p_${i}`, reconStore.id, creatorUid, "checkout_pixel", ref, 50, "USD", 1, 1, 0, null, null, bulkNow);
          }
        }
        db.exec("COMMIT");
      } catch (bulkErr) {
        db.exec("ROLLBACK");
        throw bulkErr;
      }
      const recon301 = await getStorePurchaseReconciliation(creatorUid, reconStore.id);
      assert.equal(recon301?.shopifyOrdersCount, 301, "Full-window aggregation MUST count all 301 orders (never capped at 500 rows!)");
      assert.equal(recon301?.checkoutPixelsCount, 250);
      assert.equal(recon301?.matchedOrdersCount, 250);
      assert.equal(recon301?.matchRatePct, 83, "250/301 orders MUST be 83%, NEVER truncated to 100%!");
      assert.equal(recon301?.recentOrders.length, 12);
    } finally {
      db.prepare("DELETE FROM telemetry_events WHERE store_id = ?").run(reconStore.id);
      db.prepare("DELETE FROM stores WHERE id = ?").run(reconStore.id);
    }

    // 5u. P0 Shared Retest Response Redaction: BOTH 201 success AND 503 error responses MUST redact preview_theme_id & owner user_id!
    const privPreviewOrig = await createScanRecord({
      domain: "example.com",
      userId: creatorUid,
      isPrivate: true,
      targetUrl: "https://example.com/products/widget?preview_theme_id=987654321&key=supersecret_token",
    });
    await updateScanRecord(privPreviewOrig.id, {
      status: "completed",
      bugCount: 1,
      summary: {
        ...fullSummary,
        isPrivate: true,
        isPreviewUrl: true,
        targetUrl:
          "https://example.com/products/widget?preview_theme_id=987654321&key=supersecret_token",
        productUrl:
          "https://example.com/products/widget?preview_theme_id=987654321&key=supersecret_token",
      },
      bugs: [criticalBug],
      domain: "example.com",
    });
    const createdRetestIds: string[] = [];
    const prevWarmUrl = process.env.SCANNER_WORKER_URL;
    const prevWarmSecret = process.env.SCANNER_WEBHOOK_SECRET;
    const prevGhToken = process.env.GITHUB_ACTIONS_TOKEN;
    const prevGhRepo = process.env.GITHUB_REPO;

    // Spin up a tiny mock warm worker so we test BOTH the real 201 success path AND the real 503 error path (with ZERO stray Chromium!)
    const mockWorker = http.createServer((_req, res) => {
      res.writeHead(202, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ queued: true }));
    });
    await new Promise<void>((resolve) => mockWorker.listen(0, "127.0.0.1", () => resolve()));
    const workerPort = (mockWorker.address() as { port: number }).port;

    try {
      // Case A: Real HTTP 201 retest launched via shared link while signed out!
      process.env.SCANNER_WORKER_URL = `http://127.0.0.1:${workerPort}`;
      process.env.SCANNER_WEBHOOK_SECRET = "qa_retest_secret";
      delete process.env.GITHUB_ACTIONS_TOKEN;
      delete process.env.GITHUB_REPO;
      const previewShare = createReportShareToken(privPreviewOrig.id);

      const okRetestRes = await postRetestRoute(
        new Request(
          `http://localhost/api/scans/${privPreviewOrig.id}/retest?share=${previewShare}`,
          { method: "POST", headers: { "x-forwarded-for": "10.0.60.1" } }
        ),
        { params: Promise.resolve({ id: privPreviewOrig.id }) }
      );
      assert.equal(okRetestRes.status, 201, "Authorized shared retest MUST return 201");
      const okRetestJson = await okRetestRes.json();
      assert.equal(okRetestJson.runnerMode, "warm-worker");
      const okRaw = JSON.stringify(okRetestJson);
      if (okRetestJson.scan?.id) createdRetestIds.push(okRetestJson.scan.id);
      assert.ok(!okRaw.includes("987654321"), "201 shared retest response MUST redact preview_theme_id");
      assert.ok(!okRaw.includes("supersecret_token"), "201 shared retest response MUST redact preview key");
      assert.ok(!okRaw.includes(creatorUid), "201 shared retest response MUST NEVER leak original owner user_id");
      assert.equal(okRetestJson.scan?.user_id, null);
      assert.ok(okRetestJson.shareToken, "Client MUST receive scoped shareToken for the new private retest");

      // Case B: Real HTTP 503 dispatch-failure error response (with populated `scan` object!) MUST ALSO redact preview_theme_id & owner user_id!
      delete process.env.SCANNER_WORKER_URL;
      process.env.GITHUB_ACTIONS_TOKEN = "invalid_qa_token_for_503_check";
      process.env.GITHUB_REPO = "invalid-owner-qa/invalid-repo-qa";
      const errRetestRes = await postRetestRoute(
        new Request(
          `http://localhost/api/scans/${privPreviewOrig.id}/retest?share=${previewShare}`,
          { method: "POST", headers: { "x-forwarded-for": "10.0.60.2" } }
        ),
        { params: Promise.resolve({ id: privPreviewOrig.id }) }
      );
      assert.equal(errRetestRes.status, 503, "Failed dispatch MUST return 503 error with redacted scan payload");
      const errRetestJson = await errRetestRes.json();
      const errRaw = JSON.stringify(errRetestJson);
      if (errRetestJson.scan?.id) createdRetestIds.push(errRetestJson.scan.id);
      assert.ok(errRetestJson.scan?.id, "Error response includes failed scan reference");
      assert.ok(!errRaw.includes("987654321"), "Error retest response MUST redact preview_theme_id");
      assert.ok(!errRaw.includes("supersecret_token"), "Error retest response MUST redact preview key");
      assert.ok(!errRaw.includes(creatorUid), "Error retest response MUST NEVER leak original owner user_id");
      assert.equal(errRetestJson.scan?.user_id, null);
    } finally {
      mockWorker.close();
      if (prevWarmUrl === undefined) delete process.env.SCANNER_WORKER_URL;
      else process.env.SCANNER_WORKER_URL = prevWarmUrl;
      if (prevWarmSecret === undefined) delete process.env.SCANNER_WEBHOOK_SECRET;
      else process.env.SCANNER_WEBHOOK_SECRET = prevWarmSecret;
      if (prevGhToken === undefined) delete process.env.GITHUB_ACTIONS_TOKEN;
      else process.env.GITHUB_ACTIONS_TOKEN = prevGhToken;
      if (prevGhRepo === undefined) delete process.env.GITHUB_REPO;
      else process.env.GITHUB_REPO = prevGhRepo;
      for (const rid of createdRetestIds) {
        db.prepare("DELETE FROM scans WHERE id = ?").run(rid);
      }
      db.prepare("DELETE FROM scans WHERE id = ?").run(privPreviewOrig.id);
    }

    // 5v. P0 Legacy Proof Inventory: Paginates 1,001+ rows AND NEVER certifies cleanup on HTTP 503 outage!
    const chk503 = await verifyPublicUrlInaccessible(
      "https://proj.supabase.co/storage/v1/object/public/pixelwarden-proofs/x.png",
      (async () => new Response("", { status: 503 })) as unknown as typeof fetch
    );
    assert.equal(chk503.verifiedInaccessible, false, "HTTP 503 MUST keep cleanup UNVERIFIED");
    const chk200 = await verifyPublicUrlInaccessible(
      "https://proj.supabase.co/storage/v1/object/public/pixelwarden-proofs/x.png",
      (async () => new Response("", { status: 200 })) as unknown as typeof fetch
    );
    assert.equal(chk200.verifiedInaccessible, false, "HTTP 200 MUST keep cleanup UNVERIFIED");
    const chk404 = await verifyPublicUrlInaccessible(
      "https://proj.supabase.co/storage/v1/object/public/pixelwarden-proofs/x.png",
      (async () => new Response("", { status: 404 })) as unknown as typeof fetch
    );
    assert.equal(chk404.verifiedInaccessible, true, "HTTP 404 MUST certify object inaccessible");
    const chk403 = await verifyPublicUrlInaccessible(
      "https://proj.supabase.co/storage/v1/object/public/pixelwarden-proofs/x.png",
      (async () => new Response("", { status: 403 })) as unknown as typeof fetch
    );
    assert.equal(chk403.verifiedInaccessible, true, "HTTP 403 MUST certify object inaccessible");

    // Simulate 1,001 records across 2 pages where record #1,001 (index 1000) is a private legacy proof!
    const simRows: Array<Record<string, unknown>> = [];
    for (let i = 1; i <= 1000; i++) {
      simRows.push({
        id: `rpt_pub_${String(i).padStart(4, "0")}`,
        store_id: null,
        user_id: null,
        is_private: false,
        domain: `pub-${i}.example.com`,
        status: "completed",
        bug_count: 0,
        summary_json: { isPrivate: false },
        bugs_json: [],
        proof_png_url: null,
        error_message: null,
        created_at: now,
        completed_at: now,
      });
    }
    simRows.push({
      id: "rpt_priv_1001",
      store_id: "st_page2",
      user_id: creatorUid,
      is_private: true,
      domain: "page2-private.example.com",
      status: "completed",
      bug_count: 0,
      summary_json: { isPrivate: true },
      bugs_json: [],
      proof_png_url:
        "https://proj.supabase.co/storage/v1/object/public/pixelwarden-proofs/rpt_priv_1001.png",
      error_message: null,
      created_at: now,
      completed_at: now,
    });

    const markedPending = new Map<string, string>();
    // Run 1: HEAD check returns HTTP 503 outage -> MUST fetch page 2, process #1,001, and KEEP cleanup unverified!
    const inv503 = await runLegacyProofInventory({
      supabaseUrl: "https://proj.supabase.co",
      pageSize: 1000,
      fetchPage: async (from, to) => simRows.slice(from, to + 1),
      backfillPrivateFlag: async () => {},
      migrateScan: async () => ({
        migrated: true,
        publicDeleted: true,
        pendingCleanup: null,
        locator: "private:pixelwarden-private-proofs/rpt_priv_1001.png",
      }),
      markPendingCleanup: async (scanId, objPath) => {
        markedPending.set(scanId, objPath);
        simRows[1000].proof_png_url = "private:pixelwarden-private-proofs/rpt_priv_1001.png";
        simRows[1000].summary_json = { isPrivate: true, pendingPublicProofCleanup: objPath };
      },
      verifyPublicUrl: async () => ({
        verifiedInaccessible: false,
        status: 503,
        reason: "Non-definitive HTTP 503",
      }),
      log: () => {},
      logError: () => {},
    });
    assert.equal(inv503.pagesFetched, 2, "Inventory MUST paginate past Supabase's 1,000-row limit");
    assert.equal(inv503.totalScannedRows, 1001, "Inventory MUST scan record #1,001 on page 2");
    assert.equal(inv503.privateScans, 1);
    assert.equal(inv503.migrated, 1);
    assert.equal(inv503.remainingCleanupFailures, 1, "HTTP 503 MUST fail cleanup certification");
    assert.deepEqual(inv503.failedScanIds, ["rpt_priv_1001"]);
    assert.equal(markedPending.get("rpt_priv_1001"), "rpt_priv_1001.png");

    // Run 2: Outage clears (HEAD returns definitive HTTP 404) -> retries tombstone & certifies cleanup!
    const inv404 = await runLegacyProofInventory({
      supabaseUrl: "https://proj.supabase.co",
      pageSize: 1000,
      fetchPage: async (from, to) => simRows.slice(from, to + 1),
      backfillPrivateFlag: async () => {},
      migrateScan: async () => ({
        migrated: false,
        publicDeleted: true,
        pendingCleanup: null,
        locator: "private:pixelwarden-private-proofs/rpt_priv_1001.png",
      }),
      verifyPublicUrl: async () => ({
        verifiedInaccessible: true,
        status: 404,
        reason: "HTTP 404",
      }),
      log: () => {},
      logError: () => {},
    });
    assert.equal(inv404.pagesFetched, 2);
    assert.equal(inv404.totalScannedRows, 1001);
    assert.equal(inv404.cleanupRetriesSucceeded, 1);
    assert.equal(inv404.remainingCleanupFailures, 0);
    assert.deepEqual(inv404.failedScanIds, []);

    console.log(
      "✔ 5. Billing, Webhooks, TZ Revisions, Cloud Failure Privacy, Paginated/503-Safe Proof Inventory, Retest Redaction, Strict Recon (500/Late/301-Order) & Retest Ownership all verified!"
    );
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
