import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  parseGA4Request,
  parseMetaRequest,
  parseTikTokRequest,
  parseGoogleAdsRequest,
  parsePinterestRequest,
  parseSnapchatRequest,
  parseKlaviyoRequest,
  parseLinkedInRequest,
  validatePriceValue,
  analyzeStage,
  decodeConsentModeGcd,
  evaluateConsentCompliance,
  evaluateFunnelIntegrity,
  buildEventVerificationMatrix,
  evaluateResultCoverage,
  summarizeMetaEventIdCoverage,
} from "./parsers.mjs";
import { buildProofCardHtml, redactPreviewParamsInText, validateCartApiResponse } from "./scan.mjs";
import { isBlockedScannerUrl } from "./ssrf-guard.mjs";
import { deliverWarmJobResult, postWebhookWithRetry } from "./warm-worker.mjs";

test("GA4 parses top-level cu=USD currency without false positive", () => {
  const url =
    "https://ss3.zone.ridge.com/g/collect?v=2&tid=G-LV31RDQLDF&en=view_item&epn.value=76.00&cu=USD&dl=https%3A%2F%2Fridge.com%2Fproducts%2Fwallet&gcd=13l3l3l3l1";
  const events = parseGA4Request(url);
  assert.equal(events.length, 1);
  assert.equal(events[0].endpointHost, "ss3.zone.ridge.com");
  assert.equal(events[0].currency, "USD");
  assert.equal(events[0].value, "76.00");

  const res = analyzeStage({
    stage: "product_page",
    pageUrl: "https://ridge.com/products/wallet",
    ga4Events: events,
    siteHasGA4: true,
  });
  assert.equal(res.criticalBugs.length, 0);
});

test("GA4 parses newline-delimited POST batch and pr1 item price cleanly", () => {
  const url =
    "https://analytics.google.com/g/collect?v=2&tid=G-TEST12345&cu=USD&dl=https%3A%2F%2Fshop.com%2Fproducts%2Fshoe&gcd=13r3r3r3r5";
  const body =
    "en=page_view\r\nen=view_item&pr1=idSKU1~nmRunningShoe~pr120.00~qt1";
  const events = parseGA4Request(url, body);
  assert.equal(events.length, 2);
  assert.equal(events[1].event, "view_item");
  assert.equal(events[1].itemPrice, "120.00");
  assert.equal(events[1].currency, "USD");

  const res = analyzeStage({
    stage: "product_page",
    pageUrl: "https://shop.com/products/shoe",
    ga4Events: events,
    siteHasGA4: true,
  });
  assert.equal(res.criticalBugs.length, 0);
});

test("GA4 does NOT false-positive duplicate page_view across a genuine redirect (different dl paths)", () => {
  const e1 = parseGA4Request(
    "https://analytics.google.com/g/collect?v=2&tid=G-TEST12345&en=page_view&dl=https%3A%2F%2Fshop.com%2F&gcd=13r"
  );
  const e2 = parseGA4Request(
    "https://analytics.google.com/g/collect?v=2&tid=G-TEST12345&en=page_view&dl=https%3A%2F%2Fshop.com%2Fen-us&gcd=13r"
  );
  const res = analyzeStage({
    stage: "homepage",
    pageUrl: "https://shop.com/en-us",
    ga4Events: [...e1, ...e2],
    siteHasGA4: true,
  });
  assert.equal(res.criticalBugs.length, 0);
});

test("GA4 DOES flag duplicate page_view on identical dl path", () => {
  const e1 = parseGA4Request(
    "https://analytics.google.com/g/collect?v=2&tid=G-TEST12345&en=page_view&dl=https%3A%2F%2Fshop.com%2F&gcd=13r"
  );
  const e2 = parseGA4Request(
    "https://analytics.google.com/g/collect?v=2&tid=G-TEST12345&en=page_view&dl=https%3A%2F%2Fwww.shop.com%2F%3Futm_source%3Dfb&gcd=13r"
  );
  const res = analyzeStage({
    stage: "homepage",
    pageUrl: "https://shop.com/",
    ga4Events: [...e1, ...e2],
    siteHasGA4: true,
  });
  assert.equal(res.criticalBugs.length, 1);
  assert.equal(res.criticalBugs[0].code, "GA4_DUPLICATE_PAGEVIEW");
});

test("GA4 ignores Google Ads AW- tags when checking GA4 properties", () => {
  const events = parseGA4Request(
    "https://www.google.com/g/collect?v=2&tid=AW-930458877&en=page_view"
  );
  assert.equal(events.length, 0);
});

test("Meta Pixel catches currency symbol inside cd[value] ($99.00) & missing content_ids", () => {
  const m = parseMetaRequest(
    "https://www.facebook.com/tr/?id=123456&ev=ViewContent&cd[value]=%2499.00&cd[currency]=USD&dl=https%3A%2F%2Fshop.com%2Fproducts%2Fa"
  );
  assert.ok(m);
  const res = analyzeStage({
    stage: "product_page",
    pageUrl: "https://shop.com/products/a",
    metaEvents: [m],
    siteHasMeta: true,
  });
  const codes = [...res.criticalBugs, ...res.warnings].map((b) => b.code);
  assert.ok(codes.includes("META_VIEWCONTENT_INVALID_REVENUE"));
  assert.ok(codes.includes("META_VIEWCONTENT_MISSING_CONTENT_IDS"));
});

test("Meta Pixel allows duplicate ViewContent ONLY if identical eid deduplication exists", () => {
  const m1 = parseMetaRequest(
    "https://www.facebook.com/tr/?id=123456&ev=ViewContent&cd[value]=50&cd[currency]=USD&cd[content_ids]=[1]&eid=evt_same_123"
  );
  const m2 = parseMetaRequest(
    "https://www.facebook.com/tr/?id=123456&ev=ViewContent&cd[value]=50&cd[currency]=USD&cd[content_ids]=[1]&eid=evt_same_123"
  );
  const resDedup = analyzeStage({
    stage: "product_page",
    pageUrl: "https://shop.com/products/a",
    metaEvents: [m1, m2],
    siteHasMeta: true,
  });
  assert.equal(resDedup.criticalBugs.length, 0);
  assert.equal(
    resDedup.warnings.filter((b) => b.code === "META_DUPLICATE_VIEWCONTENT").length,
    0
  );

  const m3 = parseMetaRequest(
    "https://www.facebook.com/tr/?id=123456&ev=ViewContent&cd[value]=50&cd[currency]=USD&cd[content_ids]=[1]&eid=evt_diff_999"
  );
  const resDup = analyzeStage({
    stage: "product_page",
    pageUrl: "https://shop.com/products/a",
    metaEvents: [m1, m3],
    siteHasMeta: true,
  });
  assert.ok(
    [...resDup.criticalBugs, ...resDup.warnings].some(
      (b) => b.code === "META_DUPLICATE_VIEWCONTENT"
    )
  );
});

test("Absent browser Meta AddToCart is qualified as warning (notes CAPI and bot_detected)", () => {
  const bugs = evaluateFunnelIntegrity({
    productUrl: "https://ridge.com/products/wallet",
    allProductGa4Events: [{ event: "bot_detected", tid: "G-TEST123" }],
    allProductMetaEvents: [{ event: "ViewContent", id: "12345" }],
    productDataLayerEvents: [],
    atcDataLayerEvents: [],
    cartMutationConfirmed: true,
    siteHasGA4: true,
    siteHasMeta: true,
  });
  const metaMiss = bugs.find((b) => b.code === "META_ADD_TO_CART_NOT_FIRING");
  assert.ok(metaMiss);
  assert.equal(metaMiss.severity, "warning");
  assert.ok(metaMiss.detail.includes("bot_detected"));
  assert.ok(metaMiss.detail.includes("CAPI"));
});

test("DataLayer pushed add_to_cart with ZERO GA4 network hit triggers DATALAYER_ADD_TO_CART_DROPPED", () => {
  const bugs = evaluateFunnelIntegrity({
    productUrl: "https://shop.com/products/a",
    allProductGa4Events: [],
    allProductMetaEvents: [],
    productDataLayerEvents: [],
    atcDataLayerEvents: ["add_to_cart"],
    cartMutationConfirmed: true,
    siteHasGA4: true,
    siteHasMeta: false,
  });
  assert.ok(bugs.some((b) => b.code === "DATALAYER_ADD_TO_CART_DROPPED"));
});

test("Delayed GA4 view_item arriving after 5s batch flush does NOT false-positive DATALAYER_VIEW_ITEM_DROPPED", () => {
  const delayedHit = parseGA4Request(
    "https://analytics.google.com/g/collect?v=2&tid=G-TEST12345&en=view_item&epn.value=76&cu=USD"
  );
  const bugs = evaluateFunnelIntegrity({
    productUrl: "https://ridge.com/products/wallet",
    allProductGa4Events: delayedHit,
    allProductMetaEvents: [],
    productDataLayerEvents: ["view_item"],
    atcDataLayerEvents: [],
    cartMutationConfirmed: false,
    siteHasGA4: true,
    siteHasMeta: false,
  });
  assert.equal(bugs.length, 0);
});

test("Meta PageView with identical eid (e.g., ob3_plugin-set) does NOT false-positive duplicate", () => {
  const m1 = parseMetaRequest(
    "https://www.facebook.com/tr/?id=830625&ev=PageView&eid=ob3_plugin-set&dl=https%3A%2F%2Fmvmt.com%2F"
  );
  const m2 = parseMetaRequest(
    "https://www.facebook.com/tr/?id=830625&ev=PageView&eid=ob3_plugin-set&dl=https%3A%2F%2Fmvmt.com%2F"
  );
  const res = analyzeStage({
    stage: "homepage",
    pageUrl: "https://mvmt.com/",
    metaEvents: [m1, m2],
    siteHasMeta: true,
  });
  assert.equal(res.criticalBugs.length, 0);
});

test("Add-to-cart silence does NOT false-positive if cartMutationConfirmed is false", () => {
  const bugs = evaluateFunnelIntegrity({
    productUrl: "https://shop.com/products/a",
    allProductGa4Events: [],
    allProductMetaEvents: [],
    productDataLayerEvents: [],
    atcDataLayerEvents: [],
    cartMutationConfirmed: false,
    siteHasGA4: true,
    siteHasMeta: true,
  });
  assert.equal(bugs.length, 0);
});

test("Add-to-cart silence DOES fire when cartMutationConfirmed is true and pixels are active", () => {
  const bugs = evaluateFunnelIntegrity({
    productUrl: "https://shop.com/products/a",
    allProductGa4Events: [],
    allProductMetaEvents: [],
    productDataLayerEvents: [],
    atcDataLayerEvents: [],
    cartMutationConfirmed: true,
    siteHasGA4: true,
    siteHasMeta: true,
  });
  const codes = bugs.map((b) => b.code);
  assert.ok(codes.includes("GA4_ADD_TO_CART_NOT_FIRING"));
  assert.ok(codes.includes("META_ADD_TO_CART_NOT_FIRING"));
});

test("TikTok Pixel parser extracts JSON payload cleanly", () => {
  const tt = parseTikTokRequest(
    "https://analytics.tiktok.com/api/v2/pixel",
    JSON.stringify({
      event: "AddToCart",
      event_id: "tt_1",
      context: { pixel: { code: "C123456" } },
      properties: { value: 49.5, currency: "USD" },
    })
  );
  assert.ok(tt);
  assert.equal(tt.pixelId, "C123456");
  assert.equal(tt.value, "49.5");
});

test("validatePriceValue catches all corrupted formats", () => {
  assert.equal(validatePriceValue("49.99").valid, true);
  assert.equal(validatePriceValue("$49.99").valid, false);
  assert.equal(validatePriceValue("NaN").valid, false);
  assert.equal(validatePriceValue("0").valid, false);
  assert.equal(validatePriceValue("").valid, false);
  assert.equal(validatePriceValue("1,299.00").valid, false);
});

test("Checkout stage detects duplicate InitiateCheckout without matching event_id", () => {
  const m1 = parseMetaRequest(
    "https://www.facebook.com/tr/?id=991122&ev=InitiateCheckout&cd[value]=85.00&cd[currency]=USD&cd[content_ids]=[1]&eid=chk_1"
  );
  const m2 = parseMetaRequest(
    "https://www.facebook.com/tr/?id=991122&ev=InitiateCheckout&cd[value]=85.00&cd[currency]=USD&cd[content_ids]=[1]&eid=chk_2"
  );
  const res = analyzeStage({
    stage: "checkout",
    pageUrl: "https://shop.com/checkouts/c/123",
    metaEvents: [m1, m2],
    siteHasMeta: true,
  });
  assert.ok(res.criticalBugs.some((b) => b.code === "META_DUPLICATE_INITIATECHECKOUT"));
});

test("Checkout stage passes cleanly when InitiateCheckout & begin_checkout carry valid revenue + matching eid + active Consent Mode v2", () => {
  const g1 = parseGA4Request(
    "https://analytics.google.com/g/collect?v=2&tid=G-CHK12345&en=begin_checkout&epn.value=120.00&cu=USD&gcd=13r3r3r3r5"
  );
  const m1 = parseMetaRequest(
    "https://www.facebook.com/tr/?id=991122&ev=InitiateCheckout&cd[value]=120.00&cd[currency]=USD&cd[content_ids]=[1]&eid=chk_same_1"
  );
  const res = analyzeStage({
    stage: "checkout",
    pageUrl: "https://shop.com/checkouts/c/123",
    ga4Events: g1,
    metaEvents: [m1],
    siteHasGA4: true,
    siteHasMeta: true,
  });
  assert.equal(res.criticalBugs.length, 0);
  assert.equal(res.warnings.length, 0);

  // Confirm all-unset gcd=13l3l3l3l1 IS caught as GA4_MISSING_CONSENT_MODE_V2 advisory
  const gUnset = parseGA4Request(
    "https://analytics.google.com/g/collect?v=2&tid=G-UNSET123&en=page_view&gcd=13l3l3l3l1"
  );
  const resUnset = analyzeStage({
    stage: "homepage",
    pageUrl: "https://shop.com/",
    ga4Events: gUnset,
    siteHasGA4: true,
  });
  assert.ok(resUnset.warnings.some((w) => w.code === "GA4_MISSING_CONSENT_MODE_V2"));
});

test("DataLayer begin_checkout drop on confirmed checkout triggers DATALAYER_BEGIN_CHECKOUT_DROPPED", () => {
  const bugs = evaluateFunnelIntegrity({
    productUrl: "https://shop.com/products/a",
    allProductGa4Events: [{ event: "add_to_cart", tid: "G-TEST123" }],
    allProductMetaEvents: [{ event: "AddToCart", pixelId: "123" }],
    cartMutationConfirmed: true,
    checkoutUrl: "https://shop.com/checkouts/c/123",
    checkoutGa4Events: [],
    checkoutMetaEvents: [{ event: "InitiateCheckout", pixelId: "123" }],
    checkoutDataLayerEvents: ["begin_checkout"],
    checkoutNavConfirmed: true,
    siteHasGA4: true,
    siteHasMeta: true,
  });
  assert.ok(bugs.some((b) => b.code === "DATALAYER_BEGIN_CHECKOUT_DROPPED"));
  assert.equal(
    bugs.some((b) => b.code === "META_INITIATECHECKOUT_NOT_FIRING"),
    false
  );
});

test("summarizeMetaEventIdCoverage counts Meta conversion hits vs CAPI eid coverage", () => {
  const hits = [
    parseMetaRequest("https://www.facebook.com/tr/?id=1&ev=PageView"),
    parseMetaRequest("https://www.facebook.com/tr/?id=1&ev=ViewContent&eid=vc_1"),
    parseMetaRequest("https://www.facebook.com/tr/?id=1&ev=AddToCart"),
    parseMetaRequest("https://www.facebook.com/tr/?id=1&ev=InitiateCheckout&eid=ic_1"),
  ].filter(Boolean);
  const stats = summarizeMetaEventIdCoverage(hits);
  assert.equal(stats.metaConversionEventCount, 3);
  assert.equal(stats.metaEventIdCount, 2);
});

test("SSRF redirect guard blocks loopback, cloud metadata, private LANs, and file:// URLs", () => {
  assert.equal(isBlockedScannerUrl("file:///etc/passwd"), true);
  assert.equal(isBlockedScannerUrl("http://127.0.0.1:8080/admin"), true);
  assert.equal(isBlockedScannerUrl("http://169.254.169.254/latest/meta-data/"), true);
  assert.equal(isBlockedScannerUrl("http://10.0.0.5/internal"), true);
  assert.equal(isBlockedScannerUrl("http://192.168.1.1/"), true);
  assert.equal(isBlockedScannerUrl("http://[::1]:3000/"), true);
  assert.equal(isBlockedScannerUrl("https://[::ffff:127.0.0.1]/"), true);
  assert.equal(isBlockedScannerUrl("http://[::ffff:169.254.169.254]/latest/meta-data/"), true);
  assert.equal(isBlockedScannerUrl("https://metadata.internal/"), true);
  assert.equal(isBlockedScannerUrl("https://localhost/"), true);
  assert.equal(isBlockedScannerUrl("https://shop.ridge.com/products/kit"), false);
  assert.equal(isBlockedScannerUrl("data:image/svg+xml,<svg></svg>"), false);
  assert.equal(isBlockedScannerUrl("about:blank"), false);
});

test("parseGA4Request captures first-party Google Tag Gateway (/g/c) and /g/s/collect beacons while rejecting non-GA4 collect", () => {
  const gw = parseGA4Request(
    "https://www.meatigo.com/metrics/ag/g/c?v=2&tid=G-XPENFB4WKB&en=add_to_cart&cu=INR&epn.value=159&gcd=13l3l3l3l1"
  );
  assert.equal(gw.length, 1);
  assert.equal(gw[0].tid, "G-XPENFB4WKB");
  assert.equal(gw[0].event, "add_to_cart");
  assert.equal(gw[0].currency, "INR");
  assert.equal(gw[0].value, "159");

  const sc = parseGA4Request(
    "https://analytics.google.com/g/s/collect?v=2&tid=G-GWQNZ9B4WE&en=page_view"
  );
  assert.equal(sc.length, 1);
  assert.equal(sc[0].tid, "G-GWQNZ9B4WE");

  const clarity = parseGA4Request("https://l.clarity.ms/collect");
  assert.equal(clarity.length, 0);

  const signalsMirror = parseGA4Request(
    "https://stats.g.doubleclick.net/g/collect?v=2&tid=G-XPENFB4WKB&en=page_view"
  );
  assert.equal(signalsMirror.length, 0);
});

test("Multi-platform parsers extract Google Ads (standard & gateway), Pinterest, Snapchat, Klaviyo & LinkedIn strictly from real IDs", () => {
  const gads = parseGoogleAdsRequest(
    "https://www.googleadservices.com/pagead/conversion/315577355/?label=Buy&value=159&currency_code=INR"
  );
  assert.equal(gads.pixelId, "AW-315577355");
  assert.equal(gads.value, "159");
  assert.equal(gads.currency, "INR");

  const gadsGw = parseGoogleAdsRequest(
    "https://www.meatigo.com/metrics/as/d/ccm/conversion/315577355/?random=123"
  );
  assert.equal(gadsGw.pixelId, "AW-315577355");
  assert.equal(parseGoogleAdsRequest("https://www.googleadservices.com/pagead/conversion/"), null);

  const pin = parsePinterestRequest("https://ct.pinterest.com/v3/?tid=2612345678901&event=pagevisit");
  assert.equal(pin.pixelId, "2612345678901");
  assert.equal(parsePinterestRequest("https://ct.pinterest.com/v3/?event=pagevisit"), null);

  const snap = parseSnapchatRequest("https://tr.snapchat.com/p?pid=snap-99&ev=PAGE_VIEW");
  assert.equal(snap.pixelId, "snap-99");
  assert.equal(parseSnapchatRequest("https://tr.snapchat.com/p?ev=PAGE_VIEW"), null);

  const klav = parseKlaviyoRequest("https://a.klaviyo.com/api/onsite?company_id=KlavXYZ");
  assert.equal(klav.pixelId, "KlavXYZ");
  assert.equal(parseKlaviyoRequest("https://a.klaviyo.com/api/onsite"), null);

  const li = parseLinkedInRequest("https://px.ads.linkedin.com/collect?pid=7654321&conversionId=9988");
  assert.equal(li.pixelId, "7654321");
  assert.equal(li.event, "Conversion (9988)");
  assert.equal(parseLinkedInRequest("https://px.ads.linkedin.com/collect"), null);
});

test("decodeConsentModeGcd & evaluateConsentCompliance detect pre-consent violations and stuck-denied states with zero false positives", () => {
  const denied = decodeConsentModeGcd("13p3p3p3p5");
  assert.equal(denied.ad_storage, "denied");
  assert.equal(denied.analytics_storage, "denied");

  const granted = decodeConsentModeGcd("13r3r3r3r5");
  assert.equal(granted.ad_storage, "granted");
  assert.equal(granted.analytics_storage, "granted");

  const unset = decodeConsentModeGcd("13l3l3l3l1");
  assert.equal(unset.ad_storage, "unset");

  // 1. Pre-consent Meta fire + post-consent GA4 stuck denied -> both critical bugs caught
  const preMeta = [parseMetaRequest("https://www.facebook.com/tr/?id=1122334455&ev=PageView")];
  const preGa4Granted = parseGA4Request("https://www.google-analytics.com/g/collect?v=2&tid=G-TEST123456&en=page_view&gcd=13t3t3t3t5");
  const postGa4Stuck = parseGA4Request("https://www.google-analytics.com/g/collect?v=2&tid=G-TEST123456&en=page_view&gcd=13p3p3p3p5");
  const bad = evaluateConsentCompliance({
    cmpAccepted: 'button:has-text("Alle akzeptieren")',
    preConsentGa4: preGa4Granted,
    preConsentMeta: preMeta,
    postConsentGa4: postGa4Stuck,
    pageUrl: "https://shop.example.de/",
  });
  assert.ok(bad.criticalBugs.some((b) => b.code === "CONSENT_PRE_ACCEPT_META_FIRED"));
  assert.ok(bad.criticalBugs.some((b) => b.code === "GA4_CONSENT_STUCK_DENIED"));
  assert.ok(bad.warnings.some((w) => w.code === "CONSENT_PRE_ACCEPT_GA4_GRANTED"));

  // 2. Properly compliant EU store (no pre-consent Meta, pre-consent GA4 denied, post-consent GA4 granted) -> 0 faults
  const preGa4Denied = parseGA4Request("https://www.google-analytics.com/g/collect?v=2&tid=G-TEST123456&en=page_view&gcd=13p3p3p3p5");
  const postGa4Granted = parseGA4Request("https://www.google-analytics.com/g/collect?v=2&tid=G-TEST123456&en=page_view&gcd=13r3r3r3r5");
  const clean = evaluateConsentCompliance({
    cmpAccepted: "#CybotCookiebotDialogBodyLevelButtonLevelOptinAllowAll",
    preConsentGa4: preGa4Denied,
    preConsentMeta: [],
    postConsentGa4: postGa4Granted,
    pageUrl: "https://clean.example.de/",
  });
  assert.equal(clean.criticalBugs.length, 0);
  assert.equal(clean.warnings.length, 0);

  // 3. Store with no CMP banner -> 0 false positives
  const noCmp = evaluateConsentCompliance({
    cmpAccepted: "",
    preConsentGa4: preGa4Granted,
    preConsentMeta: preMeta,
    postConsentGa4: postGa4Stuck,
    pageUrl: "https://us-store.example.com/",
  });
  assert.equal(noCmp.criticalBugs.length, 0);
  assert.equal(noCmp.warnings.length, 0);
});

test("Per-property Consent Mode v2 catches second-property stuck denied, ad_user_data/ad_personalization denied, missing post-accept hit, unknown gcd, and ignores denied->granted replay", () => {
  // 1. Property A grants consent, Property B stays denied -> MUST flag Property B
  const preA = parseGA4Request("https://www.google-analytics.com/g/collect?v=2&tid=G-PROPA11111&en=page_view&gcd=13p3p3p3p5");
  const preB = parseGA4Request("https://www.google-analytics.com/g/collect?v=2&tid=G-PROPB22222&en=page_view&gcd=13p3p3p3p5");
  const postA = parseGA4Request("https://www.google-analytics.com/g/collect?v=2&tid=G-PROPA11111&en=page_view&gcd=13r3r3r3r5");
  const postB = parseGA4Request("https://www.google-analytics.com/g/collect?v=2&tid=G-PROPB22222&en=page_view&gcd=13p3p3p3p5");
  const resPartial = evaluateConsentCompliance({
    cmpAccepted: "#onetrust-accept-btn-handler",
    preConsentGa4: [...preA, ...preB],
    preConsentMeta: [],
    postConsentGa4: [...postA, ...postB],
    pageUrl: "https://multi.example.de/",
  });
  assert.ok(resPartial.criticalBugs.some((b) => b.code === "GA4_CONSENT_STUCK_DENIED" && b.pixelId === "G-PROPB22222"));
  assert.ok(!resPartial.criticalBugs.some((b) => b.pixelId === "G-PROPA11111"));

  // 2. Storage granted (r,r) but ad_user_data & ad_personalization stayed denied (p,p) -> GA4_CONSENT_AD_SIGNALS_DENIED
  const postAdDenied = parseGA4Request("https://www.google-analytics.com/g/collect?v=2&tid=G-ADV2333333&en=page_view&gcd=13r3r3p3p5");
  const resAd = evaluateConsentCompliance({
    cmpAccepted: "#onetrust-accept-btn-handler",
    preConsentGa4: [],
    preConsentMeta: [],
    postConsentGa4: postAdDenied,
    pageUrl: "https://adv2.example.de/",
  });
  assert.ok(resAd.criticalBugs.some((b) => b.code === "GA4_CONSENT_AD_SIGNALS_DENIED" && b.pixelId === "G-ADV2333333"));

  // 3. Pre-consent denied hit sent, ZERO post-accept hit arrived -> GA4_CONSENT_NO_POST_ACCEPT_UPDATE
  const resNoPost = evaluateConsentCompliance({
    cmpAccepted: "#onetrust-accept-btn-handler",
    preConsentGa4: preA,
    preConsentMeta: [],
    postConsentGa4: [],
    pageUrl: "https://silent.example.de/",
  });
  assert.ok(resNoPost.criticalBugs.some((b) => b.code === "GA4_CONSENT_NO_POST_ACCEPT_UPDATE" && b.pixelId === "G-PROPA11111"));

  // 4. Unfamiliar gcd encoding -> reported as unknown, ZERO false failure
  const unk = decodeConsentModeGcd("99z9z9z9z9");
  assert.equal(unk.unknownEncoding, true);
  assert.equal(unk.ad_storage, "unknown");
  const postUnk = parseGA4Request("https://www.google-analytics.com/g/collect?v=2&tid=G-UNK4444444&en=page_view&gcd=99z9z9z9z9");
  const resUnk = evaluateConsentCompliance({
    cmpAccepted: "#onetrust-accept-btn-handler",
    preConsentGa4: [],
    preConsentMeta: [],
    postConsentGa4: postUnk,
    pageUrl: "https://unk.example.de/",
  });
  assert.equal(resUnk.criticalBugs.length, 0);
  assert.equal(resUnk.propertyConsentStates[0].status, "unknown");

  // 5. Legitimate Consent Mode v2 denied->granted page_view replay is NOT flagged as GA4_DUPLICATE_PAGEVIEW
  const replayDenied = parseGA4Request("https://www.google-analytics.com/g/collect?v=2&tid=G-REPLAY1234&en=page_view&gcd=13p3p3p3p5&dl=https%3A%2F%2Fshop.de%2F");
  const replayGranted = parseGA4Request("https://www.google-analytics.com/g/collect?v=2&tid=G-REPLAY1234&en=page_view&gcd=13r3r3r3r5&dl=https%3A%2F%2Fshop.de%2F");
  const replayRes = analyzeStage({
    stage: "homepage",
    pageUrl: "https://shop.de/",
    ga4Events: [...replayDenied, ...replayGranted],
    siteHasGA4: true,
  });
  assert.equal(replayRes.criticalBugs.filter((b) => b.code === "GA4_DUPLICATE_PAGEVIEW").length, 0);
});

test("Custom first-party GA4 collector paths, HTTP 502 collector errors, and per-property funnel coverage", () => {
  // 1. Custom first-party path carrying valid MP v2 payload
  const custom = parseGA4Request(
    "https://metrics.brand.com/pw-ingest?v=2&tid=G-CUSTOM1234&en=add_to_cart&epn.value=49.00&cu=USD"
  );
  assert.equal(custom.length, 1);
  assert.equal(custom[0].customCollector, true);
  assert.equal(custom[0].tid, "G-CUSTOM1234");

  // 2. Collector returning HTTP 502 emits COLLECTOR_HTTP_ERROR and does NOT count as delivered
  const failed502 = parseGA4Request(
    "https://sgtm.brand.com/g/collect?v=2&tid=G-FAIL502000&en=add_to_cart&epn.value=50&cu=USD"
  );
  failed502[0].httpStatus = 502;
  failed502[0].deliveryState = "failed";
  failed502[0].failureReason = "HTTP 502";
  const stage502 = analyzeStage({
    stage: "add_to_cart",
    pageUrl: "https://brand.com/products/shirt",
    ga4Events: failed502,
    siteHasGA4: true,
  });
  assert.ok(stage502.criticalBugs.some((b) => b.code === "COLLECTOR_HTTP_ERROR" && b.pixelId === "G-FAIL502000"));

  // 3. Multi-property masking prevention: Property B fires add_to_cart, Property A only fired page_view -> Property A MUST be flagged
  const propBAtc = parseGA4Request(
    "https://www.google-analytics.com/g/collect?v=2&tid=G-PROPB99999&en=add_to_cart&epn.value=49&cu=USD"
  );
  const funnel = evaluateFunnelIntegrity({
    productUrl: "https://brand.com/products/shirt",
    allProductGa4Events: propBAtc,
    cartMutationConfirmed: true,
    siteHasGA4: true,
    siteGa4Ids: ["G-PROPA11111", "G-PROPB99999"],
  });
  assert.ok(funnel.some((f) => f.code === "GA4_ADD_TO_CART_NOT_FIRING" && f.pixelId === "G-PROPA11111"));
  assert.ok(!funnel.some((f) => f.pixelId === "G-PROPB99999"));

  // 4. Event verification matrix accurately distinguishes collector-responded (verified) vs attempted (no HTTP response) vs failed vs missing vs not_tested
  propBAtc[0].httpStatus = 204;
  propBAtc[0].deliveryState = "endpoint_accepted";
  const attemptedNoResp = parseGA4Request(
    "https://www.google-analytics.com/g/collect?v=2&tid=G-UNRESP1111&en=add_to_cart&epn.value=49&cu=USD"
  );
  // Leave attemptedNoResp[0] with default deliveryState="attempted" and httpStatus=null!
  const matrix = buildEventVerificationMatrix({
    siteType: "ecommerce",
    ga4Events: [...failed502, ...propBAtc, ...attemptedNoResp],
    metaEvents: [],
    ga4Ids: ["G-FAIL502000", "G-PROPB99999", "G-UNRESP1111"],
    metaIds: [],
    productFound: true,
    atcConfirmed: true,
    atcMethod: "network:/cart/add.js",
    checkoutConfirmed: false,
    checkoutBeaconObserved: true,
  });
  assert.ok(matrix.some((r) => r.stage === "add_to_cart" && r.pixelId === "G-FAIL502000" && r.status === "failed" && r.httpStatus === 502));
  assert.ok(matrix.some((r) => r.stage === "add_to_cart" && r.pixelId === "G-PROPB99999" && r.status === "verified" && r.httpStatus === 204));
  assert.ok(
    matrix.some((r) => r.stage === "add_to_cart" && r.pixelId === "G-UNRESP1111" && r.status === "attempted" && /no HTTP response/i.test(r.evidence)),
    "Unresponded request MUST stay 'attempted' and NEVER be labelled 'accepted'/'verified'"
  );
  assert.ok(matrix.some((r) => r.stage === "checkout" && r.status === "not_tested" && /without navigating to checkout/i.test(r.evidence)));
});

test("validateCartApiResponse confirms Shopify /cart/add.js 200 and rejects GraphQL userErrors out-of-stock", () => {
  const shopifyOk = validateCartApiResponse({
    url: "https://store.example.com/cart/add.js",
    status: 200,
    text: JSON.stringify({ id: 44123456, variant_id: 44123456, quantity: 1, title: "Espresso Kettle" }),
    isGraphql: false,
  });
  assert.equal(shopifyOk.confirmed, true);
  assert.equal(shopifyOk.rejected, false);

  const gqlNoStock = validateCartApiResponse({
    url: "https://store.example.com/api/2024-07/graphql.json",
    status: 200,
    text: JSON.stringify({
      data: {
        cartLinesAdd: {
          cart: null,
          userErrors: [{ field: ["lines"], message: "The product is out of stock." }],
        },
      },
    }),
    isGraphql: true,
  });
  assert.equal(gqlNoStock.confirmed, false);
  assert.equal(gqlNoStock.rejected, true);
  assert.match(gqlNoStock.reason, /out of stock/i);

  const gqlOk = validateCartApiResponse({
    url: "https://store.example.com/api/2024-07/graphql.json",
    status: 200,
    text: JSON.stringify({
      data: {
        cartLinesAdd: {
          cart: { id: "gid://shopify/Cart/abc123", totalQuantity: 1 },
          userErrors: [],
        },
      },
    }),
    isGraphql: true,
  });
  assert.equal(gqlOk.confirmed, true);
  assert.equal(gqlOk.rejected, false);
});

test("buildEventVerificationMatrix enforces stage/action scoping, rejects 302 redirect without terminal 2xx, and records checkout HTTP 404", () => {
  // 1. Product-page page_view MUST NOT verify homepage row!
  const prodPv = parseGA4Request(
    "https://www.google-analytics.com/g/collect?v=2&tid=G-SCOPED1111&en=page_view&dl=https%3A%2F%2Fshop.example%2Fproducts%2Fshirt"
  );
  prodPv[0].stage = "product_page";
  prodPv[0].actionId = "nav_prod_1";
  prodPv[0].httpStatus = 204;
  prodPv[0].deliveryState = "endpoint_accepted";

  // 2. Collector HTTP 302 redirect WITHOUT terminal 2xx MUST stay `attempted` (NEVER `verified`)!
  const redir302 = parseGA4Request(
    "https://collect.example.com/g/collect?v=2&tid=G-SCOPED1111&en=add_to_cart&epn.value=45&cu=USD"
  );
  redir302[0].stage = "add_to_cart";
  redir302[0].actionId = "act_cart_1";
  redir302[0].httpStatus = 302;
  redir302[0].redirectStatus = 302;
  redir302[0].deliveryState = "attempted";

  const matrix = buildEventVerificationMatrix({
    siteType: "ecommerce",
    ga4Events: [...prodPv, ...redir302],
    metaEvents: [],
    ga4Ids: ["G-SCOPED1111"],
    metaIds: [],
    homeActionId: "nav_home_1",
    productFound: true,
    productActionId: "nav_prod_1",
    atcConfirmed: true,
    atcMethod: "network:/cart/add.js",
    atcActionId: "act_cart_1",
    checkoutConfirmed: false,
    checkoutHttpStatus: 404,
    checkoutMethod: "Checkout route returned HTTP 404",
  });

  const homeRow = matrix.find((r) => r.stage === "homepage" && r.pixelId === "G-SCOPED1111");
  assert.equal(homeRow?.status, "missing", "Product-page page_view MUST NEVER verify homepage row");

  const cartRow = matrix.find((r) => r.stage === "add_to_cart" && r.pixelId === "G-SCOPED1111");
  assert.equal(cartRow?.status, "attempted", "HTTP 302 without terminal 2xx MUST stay attempted");
  assert.equal(cartRow?.httpStatus, 302);
  assert.match(cartRow?.evidence || "", /redirected.*HTTP 302/i);

  const coRow = matrix.find((r) => r.stage === "checkout");
  assert.equal(coRow?.status, "not_tested");
  assert.equal(coRow?.httpStatus, 404);
  assert.match(coRow?.evidence || "", /HTTP 404/i);
});

test("evaluateResultCoverage & buildProofCardHtml NEVER render green VERIFIED PASS on unconfirmed checkout, missing homepage, or missing product view_item", () => {
  const baseResult = {
    domain: "proof-parity.example.com",
    scannedAt: "2026-12-29T00:00:00.000Z",
    siteType: "ecommerce",
    detectedPlatform: "Shopify",
    botBlocked: false,
    consentAccepted: "No blocking CMP banner",
    productFound: true,
    productUrl: "https://proof-parity.example.com/products/mug",
    atcConfirmed: true,
    atcMethod: "network:/cart/add.js",
    checkoutConfirmed: true,
    checkoutMethod: "route:/checkout",
    checkoutHttpStatus: 200,
    ga4Ids: ["G-PARITY123"],
    metaIds: [],
    ga4HitCount: 3,
    metaHitCount: 0,
    tiktokHitCount: 0,
    criticalBugs: [],
    warnings: [],
    ga4SampleHits: [],
    metaSampleHits: [],
    extraSampleHits: [],
  };

  // 1. Checkout hit with no HTTP response (`attempted`) -> partial warning box, NEVER green pass!
  const attemptedCheckoutRes = {
    ...baseResult,
    eventMatrix: [
      { stage: "homepage", destination: "GA4", pixelId: "G-PARITY123", expectedEvent: "page_view", status: "verified", httpStatus: 204, deliveryState: "endpoint_accepted", evidence: "1x collector responded (HTTP 204)" },
      { stage: "product_page", destination: "GA4", pixelId: "G-PARITY123", expectedEvent: "view_item", status: "verified", httpStatus: 204, deliveryState: "endpoint_accepted", evidence: "1x collector responded (HTTP 204)" },
      { stage: "add_to_cart", destination: "GA4", pixelId: "G-PARITY123", expectedEvent: "add_to_cart", status: "verified", httpStatus: 204, deliveryState: "endpoint_accepted", evidence: "1x collector responded (HTTP 204)" },
      { stage: "checkout", destination: "GA4", pixelId: "G-PARITY123", expectedEvent: "begin_checkout", status: "attempted", httpStatus: null, deliveryState: "attempted", evidence: "1x request sent (no HTTP response confirmed)" },
    ],
  };
  const covCo = evaluateResultCoverage(attemptedCheckoutRes);
  assert.equal(covCo.verdict, "partial");
  assert.match(covCo.headline, /CHECKOUT SIGNAL UNCONFIRMED/i);
  const htmlCo = buildProofCardHtml(attemptedCheckoutRes);
  assert.ok(htmlCo.includes('<div class="warn-box">'), "Proof PNG MUST render warn-box on unconfirmed checkout");
  assert.ok(!htmlCo.includes('<div class="pass-box">'), "Proof PNG MUST NOT render pass-box on unconfirmed checkout");
  assert.ok(!htmlCo.includes("VERIFIED PASS"));
  assert.ok(htmlCo.includes("CHECKOUT SIGNAL UNCONFIRMED"));

  // 2. Missing homepage page_view -> partial warning box, NEVER green pass!
  const missingHomeRes = {
    ...baseResult,
    eventMatrix: [
      { stage: "homepage", destination: "GA4", pixelId: "G-PARITY123", expectedEvent: "page_view", status: "missing", httpStatus: null, deliveryState: "not_observed", evidence: "Not observed in browser network capture" },
      { stage: "product_page", destination: "GA4", pixelId: "G-PARITY123", expectedEvent: "view_item", status: "verified", httpStatus: 204, deliveryState: "endpoint_accepted", evidence: "1x collector responded (HTTP 204)" },
      { stage: "add_to_cart", destination: "GA4", pixelId: "G-PARITY123", expectedEvent: "add_to_cart", status: "verified", httpStatus: 204, deliveryState: "endpoint_accepted", evidence: "1x collector responded (HTTP 204)" },
      { stage: "checkout", destination: "GA4", pixelId: "G-PARITY123", expectedEvent: "begin_checkout", status: "verified", httpStatus: 204, deliveryState: "endpoint_accepted", evidence: "1x collector responded (HTTP 204)" },
    ],
  };
  const htmlHome = buildProofCardHtml(missingHomeRes);
  assert.ok(htmlHome.includes('<div class="warn-box">') && !htmlHome.includes('<div class="pass-box">'));
  assert.ok(htmlHome.includes("HOMEPAGE SIGNAL UNCONFIRMED"));

  // 3. Missing product view_item -> partial warning box, NEVER green pass!
  const missingProdRes = {
    ...baseResult,
    eventMatrix: [
      { stage: "homepage", destination: "GA4", pixelId: "G-PARITY123", expectedEvent: "page_view", status: "verified", httpStatus: 204, deliveryState: "endpoint_accepted", evidence: "1x collector responded (HTTP 204)" },
      { stage: "product_page", destination: "GA4", pixelId: "G-PARITY123", expectedEvent: "view_item", status: "missing", httpStatus: null, deliveryState: "not_observed", evidence: "Not observed in browser network capture" },
      { stage: "add_to_cart", destination: "GA4", pixelId: "G-PARITY123", expectedEvent: "add_to_cart", status: "verified", httpStatus: 204, deliveryState: "endpoint_accepted", evidence: "1x collector responded (HTTP 204)" },
      { stage: "checkout", destination: "GA4", pixelId: "G-PARITY123", expectedEvent: "begin_checkout", status: "verified", httpStatus: 204, deliveryState: "endpoint_accepted", evidence: "1x collector responded (HTTP 204)" },
    ],
  };
  const htmlProd = buildProofCardHtml(missingProdRes);
  assert.ok(htmlProd.includes('<div class="warn-box">') && !htmlProd.includes('<div class="pass-box">'));
  assert.ok(htmlProd.includes("PRODUCT SIGNAL UNCONFIRMED"));

  // 4. Server-authoritative baseline failure (`EXPECTED_GA4_PIXEL_MISSING`) overrides clean scanner output on PNG!
  const baselineFailHtml = buildProofCardHtml(
    {
      ...baseResult,
      criticalBugs: [
        {
          code: "EXPECTED_GA4_PIXEL_MISSING",
          stage: "baseline_check",
          pixelId: "G-MISSING99",
          detail: "Expected GA4 property (G-MISSING99) fired ZERO requests",
          url: "https://proof-parity.example.com",
        },
      ],
    },
    {
      verdict: "fail",
      headline: "FAIL · 1 CRITICAL ISSUE",
      explanation: "Confirmed high-impact tracking defects were captured.",
      missingSteps: [],
      checkoutInitiated: true,
    }
  );
  assert.ok(baselineFailHtml.includes("EXPECTED_GA4_PIXEL_MISSING"));
  assert.ok(!baselineFailHtml.includes('<div class="pass-box">'));
});

test("validateCartApiResponse strictly rejects empty HTTP 204, zero-item GraphQL cart, and zero-quantity REST payloads", () => {
  const empty204 = validateCartApiResponse({
    url: "https://store.example.com/cart/add.js",
    status: 204,
    text: "",
    isGraphql: false,
  });
  assert.equal(empty204.confirmed, false, "Empty HTTP 204 MUST NOT confirm cart without before/after cart delta");
  assert.equal(empty204.ambiguous, true);

  const gqlEmptyCart = validateCartApiResponse({
    url: "https://store.example.com/api/2024-07/graphql.json",
    status: 200,
    text: JSON.stringify({
      data: {
        cartLinesAdd: {
          cart: { id: "gid://shopify/Cart/empty1", totalQuantity: 0, lines: { edges: [] } },
          userErrors: [],
        },
      },
    }),
    isGraphql: true,
  });
  assert.equal(gqlEmptyCart.confirmed, false, "GraphQL cart with totalQuantity 0 MUST be rejected even if cart.id exists");
  assert.equal(gqlEmptyCart.rejected, true);

  const restZeroQty = validateCartApiResponse({
    url: "https://store.example.com/cart/add.js",
    status: 200,
    text: JSON.stringify({ id: 123, quantity: 0 }),
    isGraphql: false,
  });
  assert.equal(restZeroQty.confirmed, false);
  assert.equal(restZeroQty.rejected, true);
});

test("buildProofCardHtml redacts Shopify draft preview query params from URLs, findings, and captured network hits", () => {
  const secretToken = "9988776655";
  assert.equal(
    redactPreviewParamsInText(
      `https://shop.example.com/products/mug?preview_theme_id=${secretToken}&pb=0&variant=42&key=abc123`
    ),
    "https://shop.example.com/products/mug?variant=42"
  );

  const html = buildProofCardHtml({
    domain: "shop.example.com",
    scannedAt: "2026-12-30T00:00:00Z",
    siteType: "ecommerce",
    detectedPlatform: "Shopify",
    productFound: true,
    productUrl: `https://shop.example.com/products/mug?preview_theme_id=${secretToken}&pb=0`,
    atcConfirmed: true,
    checkoutConfirmed: false,
    checkoutAttempted: true,
    checkoutState: "blocked",
    checkoutGate: "otp_login_required",
    ga4Ids: ["G-PRIV12345"],
    metaIds: [],
    ga4HitCount: 3,
    metaHitCount: 0,
    criticalBugs: [
      {
        code: "GA4_DUPLICATE_ADD_TO_CART",
        stage: "add_to_cart",
        detail: `Duplicate fired on https://shop.example.com/products/mug?preview_theme_id=${secretToken}&token=xyz`,
        url: `https://shop.example.com/products/mug?preview_theme_id=${secretToken}&pb=0`,
      },
    ],
    warnings: [],
    ga4SampleHits: [
      `POST /g/collect en=page_view dl=https://shop.example.com/?preview_theme_id=${secretToken}&pb=0 [HTTP 204]`,
      `POST /g/collect en=view_item dl=https%3A%2F%2Fshop.example.com%2Fproducts%2Fmug%3Fpreview_theme_id%3D${secretToken}%26pb%3D0 [HTTP 204]`,
    ],
    metaSampleHits: [],
    extraSampleHits: [],
  });

  assert.ok(!html.includes("preview_theme_id"), "Proof PNG HTML MUST NEVER render preview_theme_id");
  assert.ok(!html.includes(secretToken), "Proof PNG HTML MUST NEVER leak the preview theme token");
  assert.ok(!html.includes("pb=0"), "Proof PNG HTML MUST redact pb=0");
  assert.ok(!html.includes("token=xyz"), "Proof PNG HTML MUST redact token=");
  assert.ok(html.includes("https://shop.example.com/products/mug"), "Non-sensitive product path should remain visible");
  assert.ok(html.includes("Blocked (OTP/Login Gate)"), "Proof PNG header MUST distinguish blocked checkout");
});

test("warm-worker retries transient Phase-1 HTTP 503 before uploading Proof PNG, and skips Proof PNG completely if Phase-1 fails", async () => {
  const fakePng = Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    Buffer.alloc(64, 0x41),
  ]);
  const sampleRec = {
    status: "OK",
    domain: "warm.example.com",
    criticalBugs: [],
    warnings: [],
  };
  const job = { scanId: "rpt_warm_test_1", domain: "warm.example.com", storeId: null };

  // Case A: First Phase-1 call returns 503, retry #2 returns 200 with completedAt -> THEN renders & uploads Proof PNG!
  const callsA = [];
  let renderCountA = 0;
  const pngOutA = path.join(os.tmpdir(), `pw_unit_warm_a_${Date.now()}.png`);
  try {
    const fetchMockA = async (_url, init) => {
      const body = JSON.parse(init.body);
      callsA.push(body);
      if (callsA.length === 1) {
        return { ok: false, status: 503, text: async () => "Service Unavailable" };
      }
      if (!body.proofOnly) {
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              ok: true,
              completedAt: "2026-12-30T00:05:00.000Z",
              coverage: { verdict: "pass", headline: "OK", explanation: "OK", missingSteps: [], checkoutInitiated: true },
              finalCriticalBugs: [],
            }),
        };
      }
      return { ok: true, status: 200, text: async () => JSON.stringify({ ok: true, proofAttached: true }) };
    };

    const resA = await deliverWarmJobResult({
      job,
      rec: sampleRec,
      browser: null,
      pngOut: pngOutA,
      postWebhook: (body) =>
        postWebhookWithRetry(body, {
          appUrl: "https://app.example.test",
          secret: "test_secret",
          maxAttempts: 3,
          baseDelayMs: 1,
          fetchImpl: fetchMockA,
        }),
      renderProof: async (_browser, _rec, outPath) => {
        renderCountA += 1;
        fs.writeFileSync(outPath, fakePng);
      },
    });

    assert.equal(resA.ok, true);
    assert.equal(resA.phase1Ok, true);
    assert.equal(resA.proofSent, true);
    assert.equal(renderCountA, 1);
    assert.equal(callsA.length, 3, "Expected 2 Phase-1 attempts (503 -> 200) followed by 1 Phase-2 proofOnly call");
    assert.equal(callsA[0].status, "completed");
    assert.equal(callsA[1].status, "completed");
    assert.equal(callsA[2].proofOnly, true);
    assert.equal(callsA[2].completedAt, "2026-12-30T00:05:00.000Z");
  } finally {
    if (fs.existsSync(pngOutA)) fs.unlinkSync(pngOutA);
  }

  // Case B: Persistent HTTP 503 on Phase-1 across all 3 attempts -> MUST NEVER render or upload a Proof PNG!
  const callsB = [];
  let renderCountB = 0;
  const pngOutB = path.join(os.tmpdir(), `pw_unit_warm_b_${Date.now()}.png`);
  try {
    const fetchMockB = async (_url, init) => {
      callsB.push(JSON.parse(init.body));
      return { ok: false, status: 503, text: async () => "Backend Down" };
    };

    const resB = await deliverWarmJobResult({
      job: { ...job, scanId: "rpt_warm_test_2" },
      rec: sampleRec,
      browser: null,
      pngOut: pngOutB,
      postWebhook: (body) =>
        postWebhookWithRetry(body, {
          appUrl: "https://app.example.test",
          secret: "test_secret",
          maxAttempts: 3,
          baseDelayMs: 1,
          fetchImpl: fetchMockB,
        }),
      renderProof: async () => {
        renderCountB += 1;
      },
    });

    assert.equal(resB.ok, false);
    assert.equal(resB.phase1Ok, false);
    assert.equal(resB.proofSent, false);
    assert.equal(resB.phase1Attempts, 3, "Phase-1 MUST be retried 3 times on HTTP 503");
    assert.equal(renderCountB, 0, "Proof PNG MUST NOT be rendered when Phase-1 report delivery failed");
    assert.equal(
      callsB.some((c) => c.proofOnly === true),
      false,
      "Warm worker MUST NEVER send proofOnly after Phase-1 report was rejected with 503"
    );
  } finally {
    if (fs.existsSync(pngOutB)) fs.unlinkSync(pngOutB);
  }
});
