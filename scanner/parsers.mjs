/**
 * LayerPulse Core Parsers & Zero-False-Positive Rule Engine (v2.0)
 * Pure ESM module — 100% deterministic, zero browser dependencies, fully unit-tested.
 */

export function normalizeUrlPath(rawUrl) {
  if (!rawUrl || typeof rawUrl !== "string") return "";
  try {
    const u = new URL(rawUrl);
    // Normalize trailing slash & lowercase host/path; ignore tracking query noise
    const pathname = u.pathname.replace(/\/+$/, "") || "/";
    return `${u.hostname.toLowerCase().replace(/^www\./, "")}${pathname.toLowerCase()}`;
  } catch {
    return rawUrl.trim().toLowerCase();
  }
}

/**
 * Parse GA4 item strings like: pr1=idSKU123~nmBlue Shirt~pr49.99~qt1
 */
export function parseGA4Items(params) {
  const items = [];
  for (let i = 1; i <= 10; i++) {
    const raw = params.get(`pr${i}`);
    if (!raw) continue;
    const item = {};
    const parts = raw.split("~");
    for (const part of parts) {
      if (part.startsWith("id")) item.id = part.slice(2);
      else if (part.startsWith("nm")) item.name = part.slice(2);
      else if (part.startsWith("pr")) item.price = part.slice(2);
      else if (part.startsWith("qt")) item.quantity = part.slice(2);
    }
    items.push(item);
  }
  return items;
}

/**
 * Parse GA4 Measurement Protocol v2 requests (google-analytics.com OR custom first-party sGTM domains)
 */
export function parseGA4Request(urlStr, postData = "", timestamp = Date.now()) {
  const events = [];
  let urlObj;
  try {
    urlObj = new URL(urlStr);
  } catch {
    return events;
  }

  // Ignore Google Signals companion beacons (stats.g.doubleclick.net mirrors every GA4 hit and is NOT a duplicate tag)
  if (urlObj.hostname === "stats.g.doubleclick.net") return events;

  const spBase = urlObj.searchParams;
  const tidBase = spBase.get("tid") || "";
  const isGA4Path =
    /\/g\/(?:s\/)?collect\b|\/g\/c(?:\/|$)|\/collect$/i.test(urlObj.pathname);
  const isGA4 =
    isGA4Path &&
    (spBase.get("v") === "2" || /^G-[A-Z0-9]{4,}$/i.test(tidBase));

  if (!isGA4) return events;
  // Ignore Google Ads (AW-...) hits unless they are real GA4 (G-...)
  if (tidBase && !/^G-[A-Z0-9]{4,}$/i.test(tidBase)) return events;

  const extractEvent = (sp, isBatch) => {
    const en = sp.get("en");
    if (!en) return null;
    const tid = sp.get("tid") || tidBase || "UNKNOWN";
    if (!/^G-[A-Z0-9]{4,}$/i.test(tid)) return null;

    const dl = sp.get("dl") || spBase.get("dl") || "";
    const cu =
      sp.get("cu") ??
      sp.get("ep.currency") ??
      spBase.get("cu") ??
      spBase.get("ep.currency") ??
      "";
    const directVal =
      sp.get("epn.value") ??
      sp.get("ep.value") ??
      spBase.get("epn.value") ??
      spBase.get("ep.value") ??
      "";
    const items = parseGA4Items(sp.has("pr1") ? sp : spBase);
    const itemPrice =
      items.length > 0 && items[0].price !== undefined ? items[0].price : "";

    const gcs = sp.get("gcs") || spBase.get("gcs") || "";
    const gcd = sp.get("gcd") || spBase.get("gcd") || "";
    const txId =
      sp.get("ep.transaction_id") ?? spBase.get("ep.transaction_id") ?? "";

    return {
      platform: "GA4",
      endpointHost: urlObj.hostname,
      tid,
      event: en,
      dl,
      normalizedDl: normalizeUrlPath(dl),
      value: directVal,
      itemPrice,
      currency: cu,
      items,
      transactionId: txId,
      gcs,
      gcd,
      timestamp,
      rawSample: `${urlObj.hostname}${urlObj.pathname}${
        isBatch ? " [POST batch]" : ""
      }?tid=${tid}&en=${en}${directVal ? `&val=${directVal}` : ""}${
        cu ? `&cu=${cu}` : ""
      }`,
    };
  };

  if (spBase.get("en")) {
    const ev = extractEvent(spBase, false);
    if (ev) events.push(ev);
  }

  if (postData && typeof postData === "string") {
    const lines = postData.split(/\r?\n/).filter((l) => l.includes("en="));
    for (const line of lines) {
      const sp = new URLSearchParams(line);
      const ev = extractEvent(sp, true);
      if (ev) events.push(ev);
    }
  }

  return events;
}

/**
 * Parse Meta Pixel requests (facebook.com/tr GET or POST)
 */
export function parseMetaRequest(urlStr, postData = "", timestamp = Date.now()) {
  let urlObj;
  try {
    urlObj = new URL(urlStr);
  } catch {
    return null;
  }

  const isMeta =
    (urlObj.hostname.includes("facebook.com") ||
      urlObj.hostname.includes("facebook.net")) &&
    urlObj.pathname.startsWith("/tr");

  if (!isMeta) return null;

  const params = new URLSearchParams(urlObj.search);
  if (postData && typeof postData === "string" && !postData.trim().startsWith("{")) {
    try {
      const bodyParams = new URLSearchParams(postData);
      for (const [k, v] of bodyParams.entries()) {
        if (!params.has(k)) params.set(k, v);
      }
    } catch {
      // ignore malformed multipart bodies
    }
  }

  const ev = params.get("ev");
  const id = params.get("id");
  // Filter non-conversion automatic Meta microdata pings
  if (
    !ev ||
    ev === "Microdata" ||
    ev === "SubscribedButtonClick" ||
    ev === "AutomaticMatching"
  ) {
    return null;
  }

  const dl = params.get("dl") || "";
  const value = params.get("cd[value]") ?? "";
  const currency = params.get("cd[currency]") ?? "";
  const contentIds =
    params.get("cd[content_ids]") ?? params.get("cd[contents]") ?? "";
  const eventId = params.get("eid") ?? "";

  return {
    platform: "META",
    pixelId: id || "UNKNOWN",
    event: ev,
    dl,
    normalizedDl: normalizeUrlPath(dl),
    value,
    currency,
    contentIds,
    eventId,
    timestamp,
    rawSample: `facebook.com/tr?id=${id || "?"}&ev=${ev}${
      value !== "" ? `&cd[value]=${value}` : ""
    }${currency ? `&cd[currency]=${currency}` : ""}${
      eventId
        ? `&eid=${
            eventId.length > 26
              ? `${eventId.slice(0, 12)}…${eventId.slice(-10)}`
              : eventId
          }`
        : ""
    }`,
  };
}

/**
 * Parse TikTok Pixel v2 POST requests
 */
export function parseTikTokRequest(urlStr, postData = "", timestamp = Date.now()) {
  if (!urlStr || !urlStr.includes("analytics.tiktok.com/api/v2/pixel")) {
    return null;
  }
  if (!postData || typeof postData !== "string") return null;
  try {
    const body = JSON.parse(postData);
    const event = body.event || "";
    const pixelId = body.context?.pixel?.code || "UNKNOWN";
    if (!event) return null;
    const props = body.properties || {};
    return {
      platform: "TIKTOK",
      pixelId,
      event,
      value: props.value !== undefined ? String(props.value) : "",
      currency: props.currency || "",
      eventId: body.event_id || "",
      timestamp,
      rawSample: `analytics.tiktok.com?pixel=${pixelId}&event=${event}${
        props.value !== undefined ? `&value=${props.value}` : ""
      }`,
    };
  } catch {
    return null;
  }
}

function mergeUrlAndFormParams(urlObj, postData) {
  const params = new URLSearchParams(urlObj.search);
  if (postData && typeof postData === "string" && !postData.trim().startsWith("{")) {
    try {
      const bp = new URLSearchParams(postData);
      for (const [k, v] of bp.entries()) {
        if (!params.has(k)) params.set(k, v);
      }
    } catch {}
  }
  return params;
}

/**
 * Parse Google Ads conversion & remarketing beacons (including Google Tag Gateway proxies)
 */
export function parseGoogleAdsRequest(urlStr, postData = "", timestamp = Date.now()) {
  let urlObj;
  try {
    urlObj = new URL(urlStr);
  } catch {
    return null;
  }
  const isStandardAds =
    (urlObj.hostname.includes("googleadservices.com") ||
      urlObj.hostname.includes("doubleclick.net")) &&
    /\/pagead\/(?:conversion|viewthroughconversion)/i.test(urlObj.pathname);
  const isGatewayAds = /\/ccm\/conversion\/\d+/i.test(urlObj.pathname);
  if (!isStandardAds && !isGatewayAds) return null;

  const params = mergeUrlAndFormParams(urlObj, postData);
  const pathMatch = urlObj.pathname.match(/\/(?:conversion|viewthroughconversion)\/(\d+)/i);
  const rawId = pathMatch?.[1] || params.get("id") || "";
  if (!rawId) return null;
  const pixelId = rawId.startsWith("AW-") ? rawId : `AW-${rawId}`;
  const label = params.get("label") || "";
  const isViewThrough = urlObj.pathname.toLowerCase().includes("viewthroughconversion");
  const event = label ? `Conversion (${label})` : isViewThrough ? "Remarketing" : "Conversion";
  const value = params.get("value") ?? "";
  const currency = params.get("currency_code") ?? params.get("currency") ?? "";

  return {
    platform: "GOOGLE_ADS",
    pixelId,
    event,
    value,
    currency,
    timestamp,
    rawSample: `${urlObj.hostname}${urlObj.pathname}?id=${pixelId}${label ? `&label=${label}` : ""}${value ? `&value=${value}` : ""}${currency ? `&currency=${currency}` : ""}`,
  };
}

/**
 * Parse Pinterest Tag requests (ct.pinterest.com)
 */
export function parsePinterestRequest(urlStr, postData = "", timestamp = Date.now()) {
  let urlObj;
  try {
    urlObj = new URL(urlStr);
  } catch {
    return null;
  }
  if (!urlObj.hostname.includes("ct.pinterest.com")) return null;
  const params = mergeUrlAndFormParams(urlObj, postData);
  const tid = params.get("tid");
  if (!tid) return null;
  const event = params.get("event") || "init";
  return {
    platform: "PINTEREST",
    pixelId: tid,
    event,
    timestamp,
    rawSample: `ct.pinterest.com${urlObj.pathname}?tid=${tid}&event=${event}`,
  };
}

/**
 * Parse Snapchat Pixel requests (tr.snapchat.com)
 */
export function parseSnapchatRequest(urlStr, postData = "", timestamp = Date.now()) {
  let urlObj;
  try {
    urlObj = new URL(urlStr);
  } catch {
    return null;
  }
  if (!urlObj.hostname.includes("tr.snapchat.com")) return null;
  const params = mergeUrlAndFormParams(urlObj, postData);
  let json = null;
  if (postData && typeof postData === "string" && postData.trim().startsWith("{")) {
    try {
      json = JSON.parse(postData);
    } catch {}
  }
  const pixelId = params.get("pid") || json?.pid || json?.pixel_id || "";
  if (!pixelId) return null;
  const event = params.get("ev") || json?.ev || json?.event_type || "PIXEL";
  return {
    platform: "SNAPCHAT",
    pixelId,
    event,
    timestamp,
    rawSample: `tr.snapchat.com${urlObj.pathname}?pid=${pixelId}&ev=${event}`,
  };
}

/**
 * Parse Klaviyo onsite & track requests
 */
export function parseKlaviyoRequest(urlStr, postData = "", timestamp = Date.now()) {
  let urlObj;
  try {
    urlObj = new URL(urlStr);
  } catch {
    return null;
  }
  const isKlaviyo =
    urlObj.hostname.includes("a.klaviyo.com") &&
    (/^\/api\/(?:track|onsite|events|client)/i.test(urlObj.pathname) ||
      urlObj.hostname.startsWith("fast.a.klaviyo.com"));
  if (!isKlaviyo) return null;

  const params = mergeUrlAndFormParams(urlObj, postData);
  let bodyJson = null;
  if (postData && typeof postData === "string" && postData.trim().startsWith("{")) {
    try {
      bodyJson = JSON.parse(postData);
    } catch {}
  }
  let decodedData = null;
  const b64 = params.get("data");
  if (b64) {
    try {
      decodedData = JSON.parse(Buffer.from(b64, "base64").toString("utf8"));
    } catch {}
  }
  const pixelId =
    params.get("company_id") || decodedData?.token || bodyJson?.token || "";
  if (!pixelId) return null;
  const event =
    bodyJson?.data?.attributes?.metric?.data?.attributes?.name ||
    bodyJson?.event ||
    decodedData?.event ||
    (urlObj.pathname.includes("onsite") ? "Onsite Ping" : "Track Event");
  return {
    platform: "KLAVIYO",
    pixelId,
    event,
    timestamp,
    rawSample: `${urlObj.hostname}${urlObj.pathname}?company=${pixelId}&event=${event}`,
  };
}

/**
 * Parse LinkedIn Insight Tag requests (px.ads.linkedin.com/collect)
 */
export function parseLinkedInRequest(urlStr, postData = "", timestamp = Date.now()) {
  let urlObj;
  try {
    urlObj = new URL(urlStr);
  } catch {
    return null;
  }
  if (!urlObj.hostname.includes("px.ads.linkedin.com") || !urlObj.pathname.includes("/collect")) {
    return null;
  }
  const params = mergeUrlAndFormParams(urlObj, postData);
  const rawPid = params.get("pid") || "";
  if (!rawPid) return null;
  const pid = rawPid.split(",")[0].trim();
  if (!pid) return null;
  const convId = params.get("conversionId") || "";
  return {
    platform: "LINKEDIN",
    pixelId: pid,
    event: convId ? `Conversion (${convId})` : "PageView",
    timestamp,
    rawSample: `px.ads.linkedin.com/collect?pid=${pid}${convId ? `&conversionId=${convId}` : ""}`,
  };
}

/**
 * Strictly validate numeric currency value strings (catches "$99.00", "NaN", "0", "undefined", "")
 */
export function validatePriceValue(raw) {
  if (raw === undefined || raw === null || String(raw).trim() === "") {
    return { valid: false, reason: "empty" };
  }
  const str = String(raw).trim();
  if (/[$€£¥₹,]/.test(str)) {
    return { valid: false, reason: `contains currency symbol/comma ("${str}")` };
  }
  if (/^(nan|null|undefined)$/i.test(str)) {
    return { valid: false, reason: `invalid literal ("${str}")` };
  }
  const num = Number(str);
  if (Number.isNaN(num)) {
    return { valid: false, reason: `non-numeric ("${str}")` };
  }
  if (num <= 0) {
    return { valid: false, reason: `zero or negative (${num})` };
  }
  return { valid: true, numeric: num };
}

const STAGE_EVENT_MAP = {
  product_page: { metaEv: "ViewContent", ga4Ev: "view_item", highImpact: false },
  add_to_cart: { metaEv: "AddToCart", ga4Ev: "add_to_cart", highImpact: true },
  checkout: { metaEv: "InitiateCheckout", ga4Ev: "begin_checkout", highImpact: true },
};

const META_CONVERSION_EVENTS = new Set([
  "ViewContent",
  "AddToCart",
  "InitiateCheckout",
  "Purchase",
]);

/**
 * Summarize how many Meta conversion events carried a CAPI deduplication `eid` parameter.
 */
export function summarizeMetaEventIdCoverage(metaEvents = []) {
  const conversions = metaEvents.filter((e) => e && META_CONVERSION_EVENTS.has(e.event));
  const withEventId = conversions.filter((e) => Boolean(e.eventId && String(e.eventId).trim()));
  return {
    metaConversionEventCount: conversions.length,
    metaEventIdCount: withEventId.length,
  };
}

/**
 * Zero-False-Positive Stage Analyzer
 *
 * @param {object} ctx
 * @param {'homepage'|'product_page'|'add_to_cart'|'checkout'} ctx.stage
 * @param {string} ctx.pageUrl
 * @param {Array} ctx.ga4Events
 * @param {Array} ctx.metaEvents
 * @param {Array} ctx.gtmErrors
 * @param {Array} ctx.dataLayerEvents - array of event names pushed to window.dataLayer in this stage
 * @param {boolean} ctx.cartMutationConfirmed - ONLY true when /cart/add 200 or cart UI state verified
 * @param {boolean} ctx.siteHasGA4 - whether GA4 fired anywhere on site
 * @param {boolean} ctx.siteHasMeta - whether Meta Pixel fired anywhere on site
 */
export function analyzeStage({
  stage,
  pageUrl,
  ga4Events = [],
  metaEvents = [],
  gtmErrors = [],
  dataLayerEvents = [],
  cartMutationConfirmed = false,
  siteHasGA4 = false,
  siteHasMeta = false,
}) {
  const criticalBugs = [];
  const warnings = [];
  const stagePath = normalizeUrlPath(pageUrl);

  // 1. GTM / gtag HTTP container failure (4xx/5xx)
  for (const err of gtmErrors) {
    criticalBugs.push({
      code: "GTM_CONTAINER_HTTP_ERROR",
      stage,
      url: pageUrl,
      detail: `Google Tag container failed with HTTP ${err.status}: ${err.url}`,
    });
  }

  // 2. GA4 duplicate page_view (ONLY if same tid AND same normalized dl pathname!)
  if (stage === "homepage" || stage === "product_page") {
    const pvByKey = new Map();
    for (const e of ga4Events) {
      if (e.event !== "page_view") continue;
      const dlKey = e.normalizedDl || stagePath;
      const key = `${e.tid}::${dlKey}`;
      pvByKey.set(key, (pvByKey.get(key) || 0) + 1);
    }
    for (const [key, count] of pvByKey.entries()) {
      if (count >= 2) {
        const [tid, dlKey] = key.split("::");
        criticalBugs.push({
          code: "GA4_DUPLICATE_PAGEVIEW",
          stage,
          url: pageUrl,
          detail: `GA4 (${tid}) fired page_view ${count}x for identical path (${dlKey}) on a single ${stage} load`,
        });
      }
    }

    // 3. Meta duplicate PageView (same pixelId + same normalized dl + NOT deduplicated by identical eid)
    const metaPvByKey = new Map();
    for (const e of metaEvents) {
      if (e.event !== "PageView") continue;
      const dlKey = e.normalizedDl || stagePath;
      const key = `${e.pixelId}::${dlKey}`;
      const arr = metaPvByKey.get(key) || [];
      arr.push(e);
      metaPvByKey.set(key, arr);
    }
    for (const [key, arr] of metaPvByKey.entries()) {
      if (arr.length >= 2) {
        const eids = arr.map((x) => x.eventId).filter(Boolean);
        const allIdenticalEid =
          eids.length === arr.length && new Set(eids).size === 1;
        if (!allIdenticalEid) {
          const [pixelId, dlKey] = key.split("::");
          criticalBugs.push({
            code: "META_DUPLICATE_PAGEVIEW",
            stage,
            url: pageUrl,
            detail: `Meta Pixel (${pixelId}) fired PageView ${arr.length}x for identical path (${dlKey}) without matching event_id deduplication`,
          });
        }
      }
    }
  }

  // 4. E-Commerce Product Page, Add-to-Cart & Checkout Schema + Duplicate Checks
  const stageCfg = STAGE_EVENT_MAP[stage];
  if (stageCfg) {
    const { metaEv: targetMetaEv, ga4Ev: targetGa4Ev, highImpact } = stageCfg;

    const mEvents = metaEvents.filter((e) => e.event === targetMetaEv);
    const gEvents = ga4Events.filter((e) => e.event === targetGa4Ev);

    // 4a. Meta value / currency / content_ids / event_id validation
    for (const e of mEvents) {
      const valCheck = validatePriceValue(e.value);
      const missingCurrency = !e.currency || !/^[A-Z]{3}$/i.test(e.currency.trim());
      if (!valCheck.valid || missingCurrency) {
        const targetList = highImpact ? criticalBugs : warnings;
        targetList.push({
          code: `META_${targetMetaEv.toUpperCase()}_INVALID_REVENUE`,
          stage,
          url: pageUrl,
          pixelId: e.pixelId,
          severity: highImpact ? "critical" : "warning",
          detail: `Meta Pixel (${e.pixelId}) ${targetMetaEv} fired with ${[
            !valCheck.valid ? `invalid cd[value]: ${valCheck.reason}` : null,
            missingCurrency
              ? `missing/invalid cd[currency] (got "${e.currency || "empty"}")`
              : null,
          ]
            .filter(Boolean)
            .join(" & ")}`,
        });
      }
      if (!e.contentIds) {
        warnings.push({
          code: `META_${targetMetaEv.toUpperCase()}_MISSING_CONTENT_IDS`,
          stage,
          url: pageUrl,
          pixelId: e.pixelId,
          severity: "warning",
          detail: `Meta Pixel (${e.pixelId}) ${targetMetaEv} fired without cd[content_ids] or cd[contents] (catalog match optimization)`,
        });
      }
      if (!e.eventId) {
        warnings.push({
          code: "META_MISSING_EVENT_ID",
          stage,
          url: pageUrl,
          pixelId: e.pixelId,
          severity: "warning",
          detail: `Meta Pixel (${e.pixelId}) ${targetMetaEv} fired with empty eid (CAPI deduplication risk)`,
        });
      }
    }

    // 4b. Meta duplicate ViewContent / AddToCart / InitiateCheckout on same pixelId
    const mByPixel = new Map();
    for (const e of mEvents) {
      const arr = mByPixel.get(e.pixelId) || [];
      arr.push(e);
      mByPixel.set(e.pixelId, arr);
    }
    for (const [pixelId, arr] of mByPixel.entries()) {
      if (arr.length >= 2) {
        const eids = arr.map((x) => x.eventId).filter(Boolean);
        const allIdenticalEid = eids.length === arr.length && new Set(eids).size === 1;
        if (!allIdenticalEid) {
          const targetList = highImpact ? criticalBugs : warnings;
          targetList.push({
            code: `META_DUPLICATE_${targetMetaEv.toUpperCase()}`,
            stage,
            url: pageUrl,
            pixelId,
            severity: highImpact ? "critical" : "warning",
            detail: `Meta Pixel (${pixelId}) fired ${targetMetaEv} ${arr.length}x on a single ${stage} action without matching event_id deduplication`,
          });
        }
      }
    }

    // 4c. GA4 view_item / add_to_cart / begin_checkout revenue & currency validation
    for (const e of gEvents) {
      const valToCheck = e.value !== "" ? e.value : e.itemPrice;
      const valCheck = validatePriceValue(valToCheck);
      const missingCurrency = !e.currency || !/^[A-Z]{3}$/i.test(e.currency.trim());
      if (!valCheck.valid || missingCurrency) {
        const targetList = highImpact ? criticalBugs : warnings;
        targetList.push({
          code: `GA4_${targetGa4Ev.toUpperCase()}_INVALID_REVENUE`,
          stage,
          url: pageUrl,
          pixelId: e.tid,
          severity: highImpact ? "critical" : "warning",
          detail: `GA4 (${e.tid}) ${targetGa4Ev} fired with ${[
            !valCheck.valid ? `invalid value: ${valCheck.reason}` : null,
            missingCurrency
              ? `missing/invalid currency (cu/ep.currency got "${e.currency || "empty"}")`
              : null,
          ]
            .filter(Boolean)
            .join(" & ")}`,
        });
      }
    }

    // 4d. GA4 duplicate view_item / add_to_cart / begin_checkout on same tid
    const gByTid = new Map();
    for (const e of gEvents) {
      gByTid.set(e.tid, (gByTid.get(e.tid) || 0) + 1);
    }
    for (const [tid, count] of gByTid.entries()) {
      if (count >= 2) {
        const targetList = highImpact ? criticalBugs : warnings;
        targetList.push({
          code: `GA4_DUPLICATE_${targetGa4Ev.toUpperCase()}`,
          stage,
          url: pageUrl,
          pixelId: tid,
          severity: highImpact ? "critical" : "warning",
          detail: `GA4 (${tid}) fired ${targetGa4Ev} ${count}x on a single ${stage} action`,
        });
      }
    }

    // 4e & 4f (dataLayer drop + ATC/checkout silence) are evaluated in evaluateFunnelIntegrity()
    // across the full product+ATC+checkout window so delayed 5s GA4 batches NEVER trigger false positives.
  }

  // 5. Secondary Warning: GA4 missing Consent Mode v2 (gcd)
  if (ga4Events.length > 0 && ga4Events.every((e) => !e.gcd)) {
    warnings.push({
      code: "GA4_MISSING_CONSENT_MODE_V2",
      stage,
      url: pageUrl,
      detail: `GA4 (${ga4Events[0].tid}) sent hits without Consent Mode v2 (gcd) parameter`,
    });
  }

  return { criticalBugs, warnings };
}

/**
 * Decode Google Consent Mode v2 `gcd` parameter into individual storage states.
 * Spec format: `13<ad_storage>3<analytics_storage>3<ad_user_data>3<ad_personalization>...`
 * Letters: p/q/u/m = denied, r/t/n/v = granted, l = unset (no default).
 */
export function decodeConsentModeGcd(gcd) {
  if (!gcd || typeof gcd !== "string") return null;
  const m = gcd.trim().match(/^1\d([a-z])\d([a-z])\d([a-z])\d([a-z])/i);
  if (!m) return null;
  const mapChar = (ch) => {
    const c = ch.toLowerCase();
    if (c === "p" || c === "q" || c === "u" || c === "m") return "denied";
    if (c === "r" || c === "t" || c === "n" || c === "v") return "granted";
    if (c === "l") return "unset";
    return "unknown";
  };
  return {
    raw: gcd.trim(),
    ad_storage: mapChar(m[1]),
    analytics_storage: mapChar(m[2]),
    ad_user_data: mapChar(m[3]),
    ad_personalization: mapChar(m[4]),
  };
}

/**
 * Evaluate pre-consent vs. post-consent Consent Mode v2 & Meta Pixel compliance.
 * Only triggers when a real CMP cookie banner was actively detected and accepted on the page
 * (zero false positives on non-CMP / US stores).
 */
export function evaluateConsentCompliance({
  cmpAccepted = "",
  preConsentGa4 = [],
  preConsentMeta = [],
  postConsentGa4 = [],
  pageUrl = "",
}) {
  const criticalBugs = [];
  const warnings = [];
  if (!cmpAccepted) return { criticalBugs, warnings };

  // 1. Pre-consent Meta Pixel firing while cookie banner is still unaccepted
  if (preConsentMeta.length > 0) {
    const first = preConsentMeta[0];
    const evNames = [...new Set(preConsentMeta.map((e) => e.event))].slice(0, 3).join(", ");
    criticalBugs.push({
      code: "CONSENT_PRE_ACCEPT_META_FIRED",
      stage: "homepage",
      url: pageUrl,
      pixelId: first.pixelId,
      severity: "critical",
      detail: `Meta Pixel (${first.pixelId}) fired ${evNames} (${preConsentMeta.length}x) BEFORE cookie consent banner (${cmpAccepted}) was accepted`,
    });
  }

  // 2. Pre-consent GA4 firing with ad_storage or analytics_storage already granted
  const preGrantedGa4 = preConsentGa4.filter((e) => {
    const dec = decodeConsentModeGcd(e.gcd);
    if (dec) return dec.ad_storage === "granted" || dec.analytics_storage === "granted";
    return /^G1(1\d|\d1)$/.test(e.gcs || "");
  });
  if (preGrantedGa4.length > 0) {
    const first = preGrantedGa4[0];
    const dec = decodeConsentModeGcd(first.gcd);
    warnings.push({
      code: "CONSENT_PRE_ACCEPT_GA4_GRANTED",
      stage: "homepage",
      url: pageUrl,
      pixelId: first.tid,
      severity: "warning",
      detail: `GA4 (${first.tid}) sent pre-consent hits with granted storage (${
        dec ? `gcd=${dec.raw}: ad_storage=${dec.ad_storage}, analytics_storage=${dec.analytics_storage}` : `gcs=${first.gcs}`
      }) before cookie banner (${cmpAccepted}) was accepted`,
    });
  }

  // 3. Post-consent GA4 stuck in denied state even after clicking Accept All
  const postWithGcd = postConsentGa4
    .map((e) => ({ e, dec: decodeConsentModeGcd(e.gcd) }))
    .filter((x) => Boolean(x.dec));
  if (postWithGcd.length > 0) {
    const anyGranted = postWithGcd.some(
      ({ dec }) => dec.ad_storage === "granted" || dec.analytics_storage === "granted"
    );
    const allDenied = postWithGcd.every(
      ({ dec }) => dec.ad_storage === "denied" && dec.analytics_storage === "denied"
    );
    if (!anyGranted && allDenied) {
      const sample = postWithGcd[postWithGcd.length - 1];
      criticalBugs.push({
        code: "GA4_CONSENT_STUCK_DENIED",
        stage: "homepage",
        url: pageUrl,
        pixelId: sample.e.tid,
        severity: "critical",
        detail: `GA4 (${sample.e.tid}) remained stuck in denied Consent Mode v2 state (gcd=${sample.dec.raw}: ad_storage=denied, analytics_storage=denied) even after accepting cookie banner (${cmpAccepted})`,
      });
    }
  }

  return { criticalBugs, warnings };
}

/**
 * Full-Funnel Post-Flush Integrity Check (Eliminates 5s GA4 Batch-Flush False Positives!)
 * Evaluates dropped dataLayer events & silent Add-to-Cart across ALL events captured on the product page + ATC phase.
 */
export function evaluateFunnelIntegrity({
  productUrl,
  allProductGa4Events = [],
  allProductMetaEvents = [],
  productDataLayerEvents = [],
  atcDataLayerEvents = [],
  cartMutationConfirmed = false,
  checkoutUrl = "",
  checkoutGa4Events = [],
  checkoutMetaEvents = [],
  checkoutDataLayerEvents = [],
  checkoutNavConfirmed = false,
  siteHasGA4 = false,
  siteHasMeta = false,
  botSignalDetected = false,
}) {
  const findings = [];
  const ga4EventNames = new Set(allProductGa4Events.map((e) => e.event));
  const metaEventNames = new Set(allProductMetaEvents.map((e) => e.event));
  const prodDl = new Set(productDataLayerEvents.map((s) => String(s).toLowerCase()));
  const atcDl = new Set(atcDataLayerEvents.map((s) => String(s).toLowerCase()));
  const checkoutGa4Names = new Set(checkoutGa4Events.map((e) => e.event));
  const checkoutMetaNames = new Set(checkoutMetaEvents.map((e) => e.event));
  const checkoutDl = new Set(checkoutDataLayerEvents.map((s) => String(s).toLowerCase()));

  const BOT_EVENT_RE = /(bot_detect|bot_challenge|captcha|turnstile|perimeterx|datadome|px_captcha|akamai_bot)/i;
  const observedBotSignal =
    Boolean(botSignalDetected) ||
    [...ga4EventNames, ...prodDl, ...atcDl, ...checkoutGa4Names, ...checkoutDl].some((ev) =>
      BOT_EVENT_RE.test(String(ev || ""))
    );

  if (siteHasGA4 && prodDl.has("view_item") && !ga4EventNames.has("view_item")) {
    findings.push({
      code: "DATALAYER_VIEW_ITEM_DROPPED",
      stage: "product_page",
      severity: "critical",
      url: productUrl,
      detail: `window.dataLayer pushed "view_item", GA4 is active on this site, but ZERO GA4 view_item network request fired after full flush`,
    });
  }

  const stageTransitions = [
    {
      confirmed: cartMutationConfirmed,
      stage: "add_to_cart",
      targetUrl: productUrl,
      actionLabel: "verified cart mutation",
      ga4Event: "add_to_cart",
      ga4Names: ga4EventNames,
      dlNames: atcDl,
      dlDropCode: "DATALAYER_ADD_TO_CART_DROPPED",
      ga4MissingCode: "GA4_ADD_TO_CART_NOT_FIRING",
      metaEvent: "AddToCart",
      metaNames: metaEventNames,
      metaMissingCode: "META_ADD_TO_CART_NOT_FIRING",
      ga4MissingHint: "Verify whether server-side GTM handles this event or if the browser cart trigger dropped.",
      metaMissingHint: "External browser checks cannot see server-side CAPI — confirm whether CAPI covers AddToCart or if the browser trigger dropped.",
    },
    {
      confirmed: checkoutNavConfirmed,
      stage: "checkout",
      targetUrl: checkoutUrl || productUrl,
      actionLabel: "checkout initiation",
      ga4Event: "begin_checkout",
      ga4Names: new Set([...ga4EventNames, ...checkoutGa4Names]),
      dlNames: checkoutDl,
      dlDropCode: "DATALAYER_BEGIN_CHECKOUT_DROPPED",
      ga4MissingCode: "GA4_BEGIN_CHECKOUT_NOT_FIRING",
      metaEvent: "InitiateCheckout",
      metaNames: new Set([...metaEventNames, ...checkoutMetaNames]),
      metaMissingCode: "META_INITIATECHECKOUT_NOT_FIRING",
      ga4MissingHint: "On Shopify Checkout Extensibility or server-side GTM, begin_checkout may fire from a sandboxed web pixel or server endpoint — confirm in GA4 DebugView.",
      metaMissingHint: "External browser checks cannot observe server-side CAPI — confirm InitiateCheckout fires via Customer Events or CAPI in Meta Test Events.",
    },
  ];

  for (const t of stageTransitions) {
    if (!t.confirmed) continue;

    if (siteHasGA4 && !t.ga4Names.has(t.ga4Event)) {
      if (t.dlNames.has(t.ga4Event)) {
        findings.push({
          code: t.dlDropCode,
          stage: t.stage,
          severity: "critical",
          url: t.targetUrl,
          detail: `window.dataLayer pushed "${t.ga4Event}" after ${t.actionLabel}, GA4 is active, but ZERO GA4 ${t.ga4Event} network request fired`,
        });
      } else {
        findings.push({
          code: t.ga4MissingCode,
          stage: t.stage,
          severity: "warning",
          url: t.targetUrl,
          detail: observedBotSignal
            ? `Browser GA4 ${t.ga4Event} was not observed after ${t.actionLabel}, and anti-bot telemetry (bot_detected) fired during this session. Verify on a repeat run or server-side GTM before treating as a fault.`
            : `Browser-side GA4 ${t.ga4Event} was not observed after ${t.actionLabel} (GA4 is active on site). ${t.ga4MissingHint}`,
        });
      }
    }

    if (siteHasMeta && !t.metaNames.has(t.metaEvent)) {
      findings.push({
        code: t.metaMissingCode,
        stage: t.stage,
        severity: "warning",
        url: t.targetUrl,
        detail: observedBotSignal
          ? `Browser Meta ${t.metaEvent} was not observed after ${t.actionLabel}, and anti-bot telemetry (bot_detected) fired during this session. External checks cannot observe server-side CAPI — verify via Meta Events Manager or repeat run.`
          : `Browser-side Meta ${t.metaEvent} was not observed after ${t.actionLabel} (Meta Pixel is active on site). ${t.metaMissingHint}`,
      });
    }
  }

  return findings;
}

/**
 * Deduplicate and consolidate repeated findings by (code + pixelId) so multi-stage
 * or multi-fire scans produce concise, executive-ready reports instead of noisy lists.
 */
export function deduplicateFindings(items = []) {
  const byKey = new Map();
  for (const item of items) {
    if (!item || !item.code) continue;
    const ga4Match = String(item.detail || "").match(/\b(G-[A-Z0-9]{6,14})\b/);
    const metaMatch = String(item.detail || "").match(/Meta Pixel \(([^)]+)\)/i);
    const pixelId = item.pixelId || (ga4Match ? ga4Match[1] : metaMatch ? metaMatch[1] : "");
    const key = `${item.code}::${pixelId || "global"}`;
    const prev = byKey.get(key);
    if (prev) {
      prev.occurrences += 1;
      if (item.stage && !prev.affectedStages.includes(item.stage)) {
        prev.affectedStages.push(item.stage);
      }
      prev.stage = prev.affectedStages.join(", ");
    } else {
      const stages = item.stage ? [item.stage] : [];
      byKey.set(key, {
        ...item,
        pixelId: pixelId || undefined,
        occurrences: 1,
        affectedStages: stages,
      });
    }
  }
  return [...byKey.values()];
}
