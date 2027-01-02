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

const STATIC_ASSET_EXT_RE =
  /\.(?:js|mjs|cjs|css|map|png|jpe?g|webp|gif|svg|ico|woff2?|ttf|eot|otf|mp4|webm|mp3|pdf|zip)(?:\?|$)/i;

/**
 * Parse GA4 Measurement Protocol v2 requests (google-analytics.com, standard sGTM paths,
 * AND custom first-party collector paths carrying valid GA4 MP v2 `v=2&tid=G-...&en=...` payloads).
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
  if (STATIC_ASSET_EXT_RE.test(urlObj.pathname)) return events;

  const spBase = urlObj.searchParams;
  const tidBase = spBase.get("tid") || "";
  const isStandardGA4Path =
    /\/g\/(?:s\/)?collect\b|\/g\/c(?:\/|$)|\/collect$/i.test(urlObj.pathname);
  const hasGa4Tid = /^G-[A-Z0-9]{4,}$/i.test(tidBase);
  const hasPostEn =
    typeof postData === "string" &&
    postData.length > 0 &&
    /(?:^|[&\r\n])en=[a-z0-9_.-]+/i.test(postData);
  const hasAnyEn = Boolean(spBase.get("en")) || hasPostEn;

  // Accept either standard GA4 / sGTM paths OR any custom collector path with explicit MP v2 signature (v=2 + G-xxx + en=)
  const isCustomMpV2Collector =
    !isStandardGA4Path && spBase.get("v") === "2" && hasGa4Tid && hasAnyEn;
  const isGA4 =
    (isStandardGA4Path && (spBase.get("v") === "2" || hasGa4Tid)) ||
    isCustomMpV2Collector;

  if (!isGA4) return events;
  // Ignore Google Ads (AW-...) hits unless they are real GA4 (G-...)
  if (tidBase && !hasGa4Tid) return events;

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
      endpointPath: urlObj.pathname,
      endpointUrl: `${urlObj.origin}${urlObj.pathname}`,
      customCollector: isCustomMpV2Collector,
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
      httpStatus: null,
      deliveryState: "attempted",
      failureReason: "",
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
    endpointHost: urlObj.hostname,
    endpointPath: urlObj.pathname,
    endpointUrl: `${urlObj.origin}${urlObj.pathname}`,
    pixelId: id || "UNKNOWN",
    event: ev,
    dl,
    normalizedDl: normalizeUrlPath(dl),
    value,
    currency,
    contentIds,
    eventId,
    httpStatus: null,
    deliveryState: "attempted",
    failureReason: "",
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
/**
 * Helper: determine coarse GA4 consent bucket ("denied" | "granted" | "unset")
 * so legitimate Consent Mode v2 denied->granted page_view replays are NOT flagged as duplicates.
 */
function getGa4ConsentBucket(ev) {
  if (!ev) return "unset";
  const dec = decodeConsentModeGcd(ev.gcd);
  if (dec && !dec.unknownEncoding && dec.configured) {
    if (dec.ad_storage === "denied" || dec.analytics_storage === "denied") {
      return "denied";
    }
    if (dec.ad_storage === "granted" || dec.analytics_storage === "granted") {
      return "granted";
    }
  }
  if (/^G1(?:00|01|10)$/.test(ev.gcs || "")) return "denied";
  if (ev.gcs === "G111") return "granted";
  if (ev.consentPhase === "pre_accept") return "pre_accept";
  return "unset";
}

export function analyzeStage({
  stage,
  pageUrl,
  ga4Events = [],
  metaEvents = [],
  gtmErrors = [],
  collectorErrors = [],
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

  // 1b. Analytics / ad collector HTTP error (e.g. first-party sGTM returning HTTP 502/500/403)
  const failedFromEvents = [...ga4Events, ...metaEvents].filter(
    (e) => e && e.deliveryState === "failed"
  );
  const allCollectorErrs = [
    ...collectorErrors,
    ...failedFromEvents.map((e) => ({
      platform: e.platform,
      pixelId: e.tid || e.pixelId || "",
      event: e.event || "",
      status: e.httpStatus || e.failureReason || "failed",
      url: e.endpointUrl || e.rawSample || pageUrl,
    })),
  ];
  const seenCollectorErrKeys = new Set();
  for (const err of allCollectorErrs) {
    const key = `${err.platform || "COLLECTOR"}::${err.pixelId || ""}::${err.status || ""}::${err.url || ""}`;
    if (seenCollectorErrKeys.has(key)) continue;
    seenCollectorErrKeys.add(key);
    criticalBugs.push({
      code: "COLLECTOR_HTTP_ERROR",
      stage,
      url: pageUrl,
      pixelId: err.pixelId || undefined,
      severity: "critical",
      detail: `${err.platform || "Analytics"} collector${err.pixelId ? ` (${err.pixelId})` : ""} rejected ${err.event ? `${err.event} ` : ""}with ${typeof err.status === "number" ? `HTTP ${err.status}` : err.status} at ${err.url}`,
    });
  }

  // Filter out failed collector hits so broken 5xx endpoints never masquerade as healthy beacons
  const deliveredGa4 = ga4Events.filter((e) => e && e.deliveryState !== "failed");
  const deliveredMeta = metaEvents.filter((e) => e && e.deliveryState !== "failed");

  // 2. GA4 duplicate page_view (same tid + normalized dl; EXCLUDES legitimate denied->granted Consent Mode replays!)
  if (stage === "homepage" || stage === "product_page") {
    const pvByKey = new Map();
    for (const e of deliveredGa4) {
      if (e.event !== "page_view") continue;
      const dlKey = e.normalizedDl || stagePath;
      const key = `${e.tid}::${dlKey}`;
      const arr = pvByKey.get(key) || [];
      arr.push(e);
      pvByKey.set(key, arr);
    }
    for (const [key, arr] of pvByKey.entries()) {
      if (arr.length >= 2) {
        // Count per consent state: 1 denied pre-consent ping + 1 granted post-consent replay is normal Advanced Consent Mode!
        const byBucket = new Map();
        for (const ev of arr) {
          const b = getGa4ConsentBucket(ev);
          byBucket.set(b, (byBucket.get(b) || 0) + 1);
        }
        const maxSameBucket = Math.max(...byBucket.values());
        const isLegitConsentReplay =
          arr.length === 2 &&
          byBucket.size === 2 &&
          (byBucket.has("denied") || byBucket.has("pre_accept")) &&
          byBucket.has("granted");

        if (!isLegitConsentReplay && maxSameBucket >= 2) {
          const [tid, dlKey] = key.split("::");
          criticalBugs.push({
            code: "GA4_DUPLICATE_PAGEVIEW",
            stage,
            url: pageUrl,
            pixelId: tid,
            detail: `GA4 (${tid}) fired page_view ${maxSameBucket}x for identical path (${dlKey}) in the same consent state on a single ${stage} load`,
          });
        }
      }
    }

    // 3. Meta duplicate PageView (same pixelId + same normalized dl + NOT deduplicated by identical eid)
    const metaPvByKey = new Map();
    for (const e of deliveredMeta) {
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
            pixelId,
            detail: `Meta Pixel (${pixelId}) fired PageView ${arr.length}x for identical path (${dlKey}) without matching browser event_id deduplication`,
          });
        }
      }
    }
  }

  // 4. E-Commerce Product Page, Add-to-Cart & Checkout Schema + Duplicate Checks
  const stageCfg = STAGE_EVENT_MAP[stage];
  if (stageCfg) {
    const { metaEv: targetMetaEv, ga4Ev: targetGa4Ev, highImpact } = stageCfg;

    const mEvents = deliveredMeta.filter((e) => e.event === targetMetaEv);
    const gEvents = deliveredGa4.filter((e) => e.event === targetGa4Ev);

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
          detail: `Meta Pixel (${e.pixelId}) ${targetMetaEv} fired without a browser event_id (eid) parameter for server CAPI deduplication`,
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
            detail: `Meta Pixel (${pixelId}) fired ${targetMetaEv} ${arr.length}x on a single ${stage} action without matching browser event_id deduplication`,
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
  }

  // 5. Secondary Warning: GA4 Consent Mode v2 not activated (missing gcd OR all four gcd signals unset `l`)
  const ga4ByTid = new Map();
  for (const e of deliveredGa4) {
    const arr = ga4ByTid.get(e.tid) || [];
    arr.push(e);
    ga4ByTid.set(e.tid, arr);
  }
  for (const [tid, list] of ga4ByTid.entries()) {
    const hasConfiguredConsent = list.some((e) => {
      const dec = decodeConsentModeGcd(e.gcd);
      return Boolean(dec && (dec.configured || dec.unknownEncoding)) || /^G1\d\d$/.test(e.gcs || "");
    });
    if (!hasConfiguredConsent) {
      const rawGcd = list.find((e) => e.gcd)?.gcd || "";
      warnings.push({
        code: "GA4_MISSING_CONSENT_MODE_V2",
        stage,
        url: pageUrl,
        pixelId: tid,
        severity: "warning",
        detail: rawGcd
          ? `GA4 (${tid}) sent gcd=${rawGcd} with all 4 Consent Mode v2 signals unset (not activated)`
          : `GA4 (${tid}) sent hits without an active Consent Mode v2 (gcd) signal`,
      });
    }
  }

  return { criticalBugs, warnings };
}

/**
 * Decode Google Consent Mode v2 `gcd` parameter into all 4 individual signal states.
 * Spec format: `1<ver><ad_storage><sep><analytics_storage><sep><ad_user_data><sep><ad_personalization>...`
 * Tag Assistant / Simo Ahava letter mapping:
 *   l = unset (Consent Mode not configured for this signal)
 *   p/q/m/u = denied
 *   r/t/n/v = granted
 *   anything else = unknown (never misclassified)
 */
export function decodeConsentModeGcd(gcd) {
  if (!gcd || typeof gcd !== "string" || !gcd.trim()) return null;
  const raw = gcd.trim();
  const m = raw.match(/^1\d([a-z])\d([a-z])\d([a-z])\d([a-z])/i);
  if (!m) {
    return {
      raw,
      ad_storage: "unknown",
      analytics_storage: "unknown",
      ad_user_data: "unknown",
      ad_personalization: "unknown",
      configured: false,
      unknownEncoding: true,
    };
  }
  const mapChar = (ch) => {
    const c = ch.toLowerCase();
    if (c === "p" || c === "q" || c === "u" || c === "m") return "denied";
    if (c === "r" || c === "t" || c === "n" || c === "v") return "granted";
    if (c === "l") return "unset";
    return "unknown";
  };
  const ad_storage = mapChar(m[1]);
  const analytics_storage = mapChar(m[2]);
  const ad_user_data = mapChar(m[3]);
  const ad_personalization = mapChar(m[4]);
  const states = [ad_storage, analytics_storage, ad_user_data, ad_personalization];
  const unknownEncoding = states.some((s) => s === "unknown");
  const configured = states.some((s) => s === "denied" || s === "granted");
  return {
    raw,
    ad_storage,
    analytics_storage,
    ad_user_data,
    ad_personalization,
    configured,
    unknownEncoding,
  };
}

/**
 * Evaluate pre-consent vs. post-consent Consent Mode v2 & Meta Pixel compliance PER PROPERTY.
 * Evaluates all 4 Consent Mode v2 signals (ad_storage, analytics_storage, ad_user_data, ad_personalization),
 * flags missing post-accept updates, flags partial-property failures, and preserves unknown encodings cleanly.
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
  const propertyConsentStates = [];
  if (!cmpAccepted) return { criticalBugs, warnings, propertyConsentStates };

  const okPreGa4 = preConsentGa4.filter((e) => e && e.deliveryState !== "failed");
  const okPostGa4 = postConsentGa4.filter((e) => e && e.deliveryState !== "failed");
  const okPreMeta = preConsentMeta.filter((e) => e && e.deliveryState !== "failed");

  // 1. Pre-consent Meta Pixel firing while cookie banner is still unaccepted (per Meta pixelId)
  const preMetaById = new Map();
  for (const e of okPreMeta) {
    const arr = preMetaById.get(e.pixelId) || [];
    arr.push(e);
    preMetaById.set(e.pixelId, arr);
  }
  for (const [pixelId, arr] of preMetaById.entries()) {
    const evNames = [...new Set(arr.map((e) => e.event))].slice(0, 3).join(", ");
    criticalBugs.push({
      code: "CONSENT_PRE_ACCEPT_META_FIRED",
      stage: "homepage",
      url: pageUrl,
      pixelId,
      severity: "critical",
      detail: `Meta Pixel (${pixelId}) fired ${evNames} (${arr.length}x) BEFORE cookie consent banner (${cmpAccepted}) was accepted`,
    });
  }

  // 2. Per-property GA4 Consent Mode v2 audit across all 4 signals
  const allTids = [
    ...new Set([
      ...okPreGa4.map((e) => e.tid).filter(Boolean),
      ...okPostGa4.map((e) => e.tid).filter(Boolean),
    ]),
  ];

  for (const tid of allTids) {
    const preList = okPreGa4.filter((e) => e.tid === tid);
    const postList = okPostGa4.filter((e) => e.tid === tid);

    // 2a. Pre-consent granted warning (for this property)
    const preGranted = preList.filter((e) => {
      const dec = decodeConsentModeGcd(e.gcd);
      if (dec && !dec.unknownEncoding) {
        return dec.ad_storage === "granted" || dec.analytics_storage === "granted";
      }
      return /^G1(1\d|\d1)$/.test(e.gcs || "");
    });
    if (preGranted.length > 0) {
      const first = preGranted[0];
      const dec = decodeConsentModeGcd(first.gcd);
      warnings.push({
        code: "CONSENT_PRE_ACCEPT_GA4_GRANTED",
        stage: "homepage",
        url: pageUrl,
        pixelId: tid,
        severity: "warning",
        detail: `GA4 (${tid}) sent pre-consent hits with granted storage (${
          dec && !dec.unknownEncoding
            ? `gcd=${dec.raw}: ad_storage=${dec.ad_storage}, analytics_storage=${dec.analytics_storage}`
            : `gcs=${first.gcs}`
        }) before cookie banner (${cmpAccepted}) was accepted`,
      });
    }

    const preLatestDec =
      preList.length > 0 ? decodeConsentModeGcd(preList[preList.length - 1].gcd) : null;
    const preWasDenied = preList.some((e) => {
      const d = decodeConsentModeGcd(e.gcd);
      if (d && !d.unknownEncoding) {
        return d.ad_storage === "denied" || d.analytics_storage === "denied";
      }
      return /^G1(?:00|01|10)$/.test(e.gcs || "");
    });

    // 2b. No post-accept hit arrived at all after pre-consent denied ping(s)
    if (preWasDenied && postList.length === 0) {
      criticalBugs.push({
        code: "GA4_CONSENT_NO_POST_ACCEPT_UPDATE",
        stage: "homepage",
        url: pageUrl,
        pixelId: tid,
        severity: "critical",
        detail: `GA4 (${tid}) sent pre-consent denied hit(s), but ZERO post-accept GA4 hits arrived after accepting cookie banner (${cmpAccepted})`,
      });
      propertyConsentStates.push({
        pixelId: tid,
        preState: preLatestDec || null,
        postState: null,
        status: "no_post_accept_update",
      });
      continue;
    }

    if (postList.length === 0) continue;

    const latestPost = postList[postList.length - 1];
    const postDec = decodeConsentModeGcd(latestPost.gcd);

    if (postDec?.unknownEncoding) {
      propertyConsentStates.push({
        pixelId: tid,
        preState: preLatestDec,
        postState: postDec,
        status: "unknown",
      });
      continue;
    }

    if (postDec && postDec.configured) {
      const storageDenied =
        postDec.ad_storage === "denied" || postDec.analytics_storage === "denied";
      const adV2Denied =
        postDec.ad_user_data === "denied" || postDec.ad_personalization === "denied";

      if (storageDenied) {
        criticalBugs.push({
          code: "GA4_CONSENT_STUCK_DENIED",
          stage: "homepage",
          url: pageUrl,
          pixelId: tid,
          severity: "critical",
          detail: `GA4 (${tid}) remained stuck in denied Consent Mode v2 storage state after accepting cookie banner (${cmpAccepted}): gcd=${postDec.raw} (ad_storage=${postDec.ad_storage}, analytics_storage=${postDec.analytics_storage}, ad_user_data=${postDec.ad_user_data}, ad_personalization=${postDec.ad_personalization})`,
        });
        propertyConsentStates.push({
          pixelId: tid,
          preState: preLatestDec,
          postState: postDec,
          status: "stuck_denied",
        });
      } else if (adV2Denied) {
        criticalBugs.push({
          code: "GA4_CONSENT_AD_SIGNALS_DENIED",
          stage: "homepage",
          url: pageUrl,
          pixelId: tid,
          severity: "critical",
          detail: `GA4 (${tid}) granted storage but kept Consent Mode v2 advertising signals denied after accepting cookie banner (${cmpAccepted}): gcd=${postDec.raw} (ad_user_data=${postDec.ad_user_data}, ad_personalization=${postDec.ad_personalization})`,
        });
        propertyConsentStates.push({
          pixelId: tid,
          preState: preLatestDec,
          postState: postDec,
          status: "ad_signals_denied",
        });
      } else {
        propertyConsentStates.push({
          pixelId: tid,
          preState: preLatestDec,
          postState: postDec,
          status: "granted",
        });
      }
    } else if (latestPost.gcs && /^G1(?:00|01|10)$/.test(latestPost.gcs)) {
      criticalBugs.push({
        code: "GA4_CONSENT_STUCK_DENIED",
        stage: "homepage",
        url: pageUrl,
        pixelId: tid,
        severity: "critical",
        detail: `GA4 (${tid}) remained in denied consent state (gcs=${latestPost.gcs}) after accepting cookie banner (${cmpAccepted})`,
      });
      propertyConsentStates.push({
        pixelId: tid,
        preState: preLatestDec,
        postState: null,
        status: "stuck_denied",
      });
    } else {
      propertyConsentStates.push({
        pixelId: tid,
        preState: preLatestDec,
        postState: postDec,
        status: "not_configured",
      });
    }
  }

  return { criticalBugs, warnings, propertyConsentStates };
}

/**
 * Full-Funnel Post-Flush Integrity Check (Eliminates 5s GA4 Batch-Flush False Positives
 * AND evaluates EVERY GA4 property and Meta pixel individually so Property B never masks Property A!)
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
  siteGa4Ids = [],
  siteMetaIds = [],
  botSignalDetected = false,
  observationWindowTruncated = false,
}) {
  const findings = [];
  const okProdGa4 = allProductGa4Events.filter((e) => e && e.deliveryState !== "failed");
  const okProdMeta = allProductMetaEvents.filter((e) => e && e.deliveryState !== "failed");
  const okCoGa4 = checkoutGa4Events.filter((e) => e && e.deliveryState !== "failed");
  const okCoMeta = checkoutMetaEvents.filter((e) => e && e.deliveryState !== "failed");

  const ga4EventNames = new Set(okProdGa4.map((e) => e.event));
  const prodDl = new Set(productDataLayerEvents.map((s) => String(s).toLowerCase()));
  const atcDl = new Set(atcDataLayerEvents.map((s) => String(s).toLowerCase()));
  const checkoutGa4Names = new Set(okCoGa4.map((e) => e.event));
  const checkoutDl = new Set(checkoutDataLayerEvents.map((s) => String(s).toLowerCase()));

  const activeGa4Ids = [
    ...new Set([
      ...siteGa4Ids.filter(Boolean),
      ...okProdGa4.map((e) => e.tid).filter(Boolean),
      ...okCoGa4.map((e) => e.tid).filter(Boolean),
    ]),
  ];
  const activeMetaIds = [
    ...new Set([
      ...siteMetaIds.filter(Boolean),
      ...okProdMeta.map((e) => e.pixelId).filter(Boolean),
      ...okCoMeta.map((e) => e.pixelId).filter(Boolean),
    ]),
  ];

  const BOT_EVENT_RE = /(bot_detect|bot_challenge|captcha|turnstile|perimeterx|datadome|px_captcha|akamai_bot)/i;
  const observedBotSignal =
    Boolean(botSignalDetected) ||
    [...ga4EventNames, ...prodDl, ...atcDl, ...checkoutGa4Names, ...checkoutDl].some((ev) =>
      BOT_EVENT_RE.test(String(ev || ""))
    );

  const windowNote = observationWindowTruncated
    ? " Observation window reached its bounded flush ceiling before all timers settled."
    : "";

  if ((siteHasGA4 || activeGa4Ids.length > 0) && prodDl.has("view_item")) {
    const tidsToCheck = activeGa4Ids.length > 0 ? activeGa4Ids : [""];
    for (const tid of tidsToCheck) {
      const fired = tid
        ? okProdGa4.some((e) => e.tid === tid && e.event === "view_item")
        : ga4EventNames.has("view_item");
      if (!fired) {
        findings.push({
          code: "DATALAYER_VIEW_ITEM_DROPPED",
          stage: "product_page",
          pixelId: tid || undefined,
          severity: "critical",
          url: productUrl,
          detail: `window.dataLayer pushed "view_item", GA4${tid ? ` (${tid})` : ""} is active on this site, but ZERO accepted GA4 view_item network request fired after full flush`,
        });
      }
    }
  }

  const stageTransitions = [
    {
      confirmed: cartMutationConfirmed,
      stage: "add_to_cart",
      targetUrl: productUrl,
      actionLabel: "verified cart mutation",
      ga4Event: "add_to_cart",
      ga4EventsPool: okProdGa4,
      dlNames: atcDl,
      dlDropCode: "DATALAYER_ADD_TO_CART_DROPPED",
      ga4MissingCode: "GA4_ADD_TO_CART_NOT_FIRING",
      metaEvent: "AddToCart",
      metaEventsPool: okProdMeta,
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
      ga4EventsPool: [...okProdGa4, ...okCoGa4],
      dlNames: checkoutDl,
      dlDropCode: "DATALAYER_BEGIN_CHECKOUT_DROPPED",
      ga4MissingCode: "GA4_BEGIN_CHECKOUT_NOT_FIRING",
      metaEvent: "InitiateCheckout",
      metaEventsPool: [...okProdMeta, ...okCoMeta],
      metaMissingCode: "META_INITIATECHECKOUT_NOT_FIRING",
      ga4MissingHint: "On Shopify Checkout Extensibility or server-side GTM, begin_checkout may fire from a sandboxed web pixel or server endpoint — confirm in GA4 DebugView.",
      metaMissingHint: "External browser checks cannot observe server-side CAPI — confirm InitiateCheckout fires via Customer Events or CAPI in Meta Test Events.",
    },
  ];

  for (const t of stageTransitions) {
    if (!t.confirmed) continue;

    if (siteHasGA4 || activeGa4Ids.length > 0) {
      const tidsToCheck = activeGa4Ids.length > 0 ? activeGa4Ids : [""];
      for (const tid of tidsToCheck) {
        const firedForTid = tid
          ? t.ga4EventsPool.some((e) => e.tid === tid && e.event === t.ga4Event)
          : t.ga4EventsPool.some((e) => e.event === t.ga4Event);
        if (!firedForTid) {
          if (t.dlNames.has(t.ga4Event)) {
            findings.push({
              code: t.dlDropCode,
              stage: t.stage,
              pixelId: tid || undefined,
              severity: "critical",
              url: t.targetUrl,
              detail: `window.dataLayer pushed "${t.ga4Event}" after ${t.actionLabel}, GA4${tid ? ` (${tid})` : ""} is active, but ZERO accepted GA4 ${t.ga4Event} request fired.${windowNote}`,
            });
          } else {
            findings.push({
              code: t.ga4MissingCode,
              stage: t.stage,
              pixelId: tid || undefined,
              severity: "warning",
              url: t.targetUrl,
              detail: observedBotSignal
                ? `Browser GA4${tid ? ` (${tid})` : ""} ${t.ga4Event} was not observed after ${t.actionLabel}, and anti-bot telemetry (bot_detected) fired during this session. Verify on a repeat run or server-side GTM before treating as a fault.${windowNote}`
                : `Browser-side GA4${tid ? ` (${tid})` : ""} ${t.ga4Event} was not observed after ${t.actionLabel}. ${t.ga4MissingHint}${windowNote}`,
            });
          }
        }
      }
    }

    if (siteHasMeta || activeMetaIds.length > 0) {
      const pixelsToCheck = activeMetaIds.length > 0 ? activeMetaIds : [""];
      for (const pixelId of pixelsToCheck) {
        const firedForPixel = pixelId
          ? t.metaEventsPool.some((e) => e.pixelId === pixelId && e.event === t.metaEvent)
          : t.metaEventsPool.some((e) => e.event === t.metaEvent);
        if (!firedForPixel) {
          findings.push({
            code: t.metaMissingCode,
            stage: t.stage,
            pixelId: pixelId || undefined,
            severity: "warning",
            url: t.targetUrl,
            detail: observedBotSignal
              ? `Browser Meta${pixelId ? ` (${pixelId})` : ""} ${t.metaEvent} was not observed after ${t.actionLabel}, and anti-bot telemetry (bot_detected) fired during this session. External checks cannot observe server-side CAPI — verify via Meta Events Manager or repeat run.${windowNote}`
              : `Browser-side Meta${pixelId ? ` (${pixelId})` : ""} ${t.metaEvent} was not observed after ${t.actionLabel}. ${t.metaMissingHint}${windowNote}`,
          });
        }
      }
    }
  }

  return findings;
}

/**
 * Build a crisp, evidence-backed per-stage, per-action, per-destination Verification Matrix.
 * Gives every agency/developer exact clarity: what action ran, which property received it,
 * HTTP acceptance status, consent state, and why any stage wasn't tested.
 */
export function buildEventVerificationMatrix({
  siteType = "ecommerce",
  ga4Events = [],
  metaEvents = [],
  ga4Ids = [],
  metaIds = [],
  homeActionId = "",
  productFound = false,
  productActionId = "",
  secondaryPageVerified = false,
  secondaryPageUrl = "",
  atcConfirmed = false,
  atcMethod = "Not confirmed",
  atcActionId = "",
  checkoutAttempted = false,
  checkoutState = "not_attempted",
  checkoutConfirmed = false,
  checkoutBeaconObserved = false,
  checkoutHttpStatus = null,
  checkoutGate = "",
  checkoutMethod = "Not triggered",
  checkoutActionId = "",
  consentAccepted = "",
  propertyConsentStates = [],
}) {
  const rows = [];
  const consentByTid = new Map(
    (propertyConsentStates || []).map((c) => [c.pixelId, c.status])
  );

  // Strictly separate terminal HTTP 2xx responses ("verified") from unresponded requests
  // or HTTP 3xx redirects without a terminal 2xx ("attempted") and HTTP 4xx/5xx/transport errors ("failed").
  // Never label an unresponded request or unfollowed 302 redirect as "accepted"/"verified"!
  const isTerminalAccepted = (e) => {
    if (!e || e.deliveryState === "failed") return false;
    if (typeof e.httpStatus === "number") {
      return e.httpStatus >= 200 && e.httpStatus < 300;
    }
    return e.deliveryState === "endpoint_accepted";
  };

  const summarizeEvents = (list) => {
    const responded = list.filter((e) => isTerminalAccepted(e));
    const attempted = list.filter((e) => e && e.deliveryState !== "failed" && !isTerminalAccepted(e));
    const failed = list.filter((e) => e && e.deliveryState === "failed");

    if (responded.length > 0) {
      const first = responded[0];
      return {
        status: "verified",
        httpStatus: first.httpStatus ?? null,
        deliveryState: "endpoint_accepted",
        evidence: `${responded.length}x collector responded${first.httpStatus ? ` (HTTP ${first.httpStatus})` : ""}${first.value ? ` · value=${first.value}${first.currency ? ` ${first.currency}` : ""}` : ""}${first.eventId ? " · browser event_id present" : ""}`,
      };
    }
    if (attempted.length > 0) {
      const first = attempted[0];
      const redirCode =
        first.redirectStatus ||
        (typeof first.httpStatus === "number" && first.httpStatus >= 300 && first.httpStatus < 400
          ? first.httpStatus
          : null);
      return {
        status: "attempted",
        httpStatus: redirCode,
        deliveryState: "attempted",
        evidence: redirCode
          ? `${attempted.length}x collector redirected (HTTP ${redirCode} — terminal 2xx response not confirmed)${first.value ? ` · value=${first.value}${first.currency ? ` ${first.currency}` : ""}` : ""}${first.eventId ? " · browser event_id present" : ""}`
          : `${attempted.length}x request sent (no HTTP response confirmed)${first.value ? ` · value=${first.value}${first.currency ? ` ${first.currency}` : ""}` : ""}${first.eventId ? " · browser event_id present" : ""}`,
      };
    }
    if (failed.length > 0) {
      const first = failed[0];
      return {
        status: "failed",
        httpStatus: first.httpStatus ?? null,
        deliveryState: "failed",
        evidence: `Collector failed (${first.httpStatus ? `HTTP ${first.httpStatus}` : first.failureReason || "network error"}) at ${first.endpointHost || ""}${first.endpointPath || ""}`,
      };
    }
    return {
      status: "missing",
      httpStatus: null,
      deliveryState: "not_observed",
      evidence: "Not observed in browser network capture",
    };
  };

  // Strictly scope each stage row to its exact navigation/action when stage or actionId metadata is present,
  // so a product-page `page_view` can NEVER verify the homepage row and an old cart hit can NEVER mask a new action.
  const matchesStageAndAction = (ev, expectedStage, requiredActionId, allowHomepageFallback = false) => {
    if (ev.stage && expectedStage) {
      const stageMatch =
        ev.stage === expectedStage ||
        (allowHomepageFallback && ev.stage === "homepage");
      if (!stageMatch) return false;
    }
    if (requiredActionId && ev.actionId) {
      return ev.actionId === requiredActionId;
    }
    return true;
  };

  // Stage 1: Homepage / Landing Load
  for (const tid of ga4Ids) {
    const matches = ga4Events.filter(
      (e) => e.tid === tid && e.event === "page_view" && matchesStageAndAction(e, "homepage", homeActionId)
    );
    const res = summarizeEvents(matches);
    rows.push({
      stage: "homepage",
      action: "Page load",
      destination: "GA4",
      pixelId: tid,
      expectedEvent: "page_view",
      consentState: consentByTid.get(tid) || (consentAccepted ? "evaluated" : "no_cmp"),
      ...res,
    });
  }
  for (const pid of metaIds) {
    const matches = metaEvents.filter(
      (e) => e.pixelId === pid && e.event === "PageView" && matchesStageAndAction(e, "homepage", homeActionId)
    );
    const res = summarizeEvents(matches);
    rows.push({
      stage: "homepage",
      action: "Page load",
      destination: "Meta Pixel",
      pixelId: pid,
      expectedEvent: "PageView",
      ...res,
    });
  }

  if (siteType === "website") {
    rows.push({
      stage: "secondary_page",
      action: secondaryPageVerified ? `Navigated to ${secondaryPageUrl || "secondary page"}` : "Secondary page navigation",
      destination: "Site Navigation",
      pixelId: "",
      expectedEvent: "page_view / PageView",
      status: secondaryPageVerified ? "verified" : "not_tested",
      httpStatus: null,
      deliveryState: secondaryPageVerified ? "endpoint_accepted" : "not_observed",
      evidence: secondaryPageVerified
        ? "Secondary internal page loaded and audited"
        : "No reachable secondary internal page verified",
    });
    return rows;
  }

  // Stage 2: Product Page
  if (!productFound) {
    rows.push({
      stage: "product_page",
      action: "Open product page",
      destination: "Funnel Step",
      pixelId: "",
      expectedEvent: "view_item / ViewContent",
      status: "not_tested",
      httpStatus: null,
      deliveryState: "not_observed",
      evidence: "No product page was reached automatically; pin an in-stock product URL to verify.",
    });
  } else {
    const landingWasProduct = Boolean(homeActionId && productActionId && homeActionId === productActionId);
    for (const tid of ga4Ids) {
      const matches = ga4Events.filter(
        (e) =>
          e.tid === tid &&
          e.event === "view_item" &&
          matchesStageAndAction(e, "product_page", productActionId, landingWasProduct)
      );
      const res = summarizeEvents(matches);
      rows.push({
        stage: "product_page",
        action: "Product page view",
        destination: "GA4",
        pixelId: tid,
        expectedEvent: "view_item",
        ...res,
      });
    }
    for (const pid of metaIds) {
      const matches = metaEvents.filter(
        (e) =>
          e.pixelId === pid &&
          e.event === "ViewContent" &&
          matchesStageAndAction(e, "product_page", productActionId, landingWasProduct)
      );
      const res = summarizeEvents(matches);
      rows.push({
        stage: "product_page",
        action: "Product page view",
        destination: "Meta Pixel",
        pixelId: pid,
        expectedEvent: "ViewContent",
        ...res,
      });
    }
  }

  // Stage 3: Add to Cart
  if (!atcConfirmed) {
    rows.push({
      stage: "add_to_cart",
      action: "Add to cart",
      destination: "Cart API / UI",
      pixelId: "",
      expectedEvent: "add_to_cart / AddToCart",
      status: "not_tested",
      httpStatus: null,
      deliveryState: "not_observed",
      evidence: `Cart mutation not confirmed (${atcMethod || "Not confirmed"}).`,
    });
  } else {
    for (const tid of ga4Ids) {
      const matches = ga4Events.filter(
        (e) =>
          e.tid === tid &&
          e.event === "add_to_cart" &&
          matchesStageAndAction(e, "add_to_cart", atcActionId)
      );
      const res = summarizeEvents(matches);
      rows.push({
        stage: "add_to_cart",
        action: `Cart confirmed (${atcMethod})`,
        destination: "GA4",
        pixelId: tid,
        expectedEvent: "add_to_cart",
        ...res,
      });
    }
    for (const pid of metaIds) {
      const matches = metaEvents.filter(
        (e) =>
          e.pixelId === pid &&
          e.event === "AddToCart" &&
          matchesStageAndAction(e, "add_to_cart", atcActionId)
      );
      const res = summarizeEvents(matches);
      rows.push({
        stage: "add_to_cart",
        action: `Cart confirmed (${atcMethod})`,
        destination: "Meta Pixel",
        pixelId: pid,
        expectedEvent: "AddToCart",
        ...res,
      });
    }
  }

  // Stage 4: Checkout Initiation
  if (!checkoutConfirmed) {
    const hasHttpErr = typeof checkoutHttpStatus === "number" && checkoutHttpStatus >= 400;
    const isTimedOutCheckout =
      !hasHttpErr &&
      (checkoutState === "timed_out" || /timed out loading/i.test(String(checkoutMethod || "")));
    const isFailedCheckout =
      hasHttpErr ||
      checkoutState === "failed" ||
      /unavailable|without (?:a rendered checkout view|usable checkout controls|interactive checkout controls)|loading shell|failed to load/i.test(
        String(checkoutMethod || "")
      );
    const isBlockedCheckout =
      !isFailedCheckout &&
      !isTimedOutCheckout &&
      (checkoutState === "blocked" ||
        checkoutGate === "otp_login_required" ||
        checkoutGate === "blocking_dialog");
    const isAttemptedNotReached =
      !isFailedCheckout &&
      !isTimedOutCheckout &&
      !isBlockedCheckout &&
      (checkoutState === "attempted_not_reached" || checkoutAttempted || checkoutBeaconObserved);
    rows.push({
      stage: "checkout",
      action: isTimedOutCheckout
        ? "Checkout timed out loading"
        : isBlockedCheckout
          ? checkoutGate === "blocking_dialog"
            ? "Checkout blocked (Modal dialog)"
            : "Checkout blocked (Login / OTP gate)"
          : isFailedCheckout
            ? "Checkout failed / unavailable"
            : isAttemptedNotReached
              ? "Checkout attempted (not reached)"
              : "Initiate checkout",
      destination: "Checkout Step",
      pixelId: "",
      expectedEvent: "begin_checkout / InitiateCheckout",
      status: isFailedCheckout && !hasHttpErr ? "failed" : "not_tested",
      httpStatus: hasHttpErr ? checkoutHttpStatus : checkoutHttpStatus ?? null,
      deliveryState: isFailedCheckout ? "failed" : "not_observed",
      evidence: hasHttpErr
        ? `Checkout route failed with HTTP ${checkoutHttpStatus} (checkout page did not load).`
        : isTimedOutCheckout
          ? `${checkoutMethod || "Checkout form remained in a loading state past the observation timeout."}${checkoutBeaconObserved ? " (A checkout beacon fired before the form finished loading.)" : ""}`
          : isFailedCheckout
            ? `${checkoutMethod || "Checkout page was unavailable or rendered without interactive checkout controls."}${checkoutBeaconObserved ? " (A checkout beacon fired, but checkout was unavailable.)" : ""}`
            : isBlockedCheckout
              ? checkoutGate === "blocking_dialog"
                ? `${checkoutMethod || "Checkout controls were covered by a blocking modal dialog."}`
                : "Checkout attempted, but blocked by storefront login/OTP gate (browser checkout not reached)."
              : !atcConfirmed
                ? "Skipped because cart mutation was not confirmed."
                : checkoutBeaconObserved
                  ? "Checkout attempted, but checkout page did not load (a checkout tag fired without navigating to checkout)."
                  : isAttemptedNotReached
                    ? `Checkout attempted, but checkout view did not open (${checkoutMethod || "stayed on prior page"}).`
                    : `Checkout wasn't tested (${checkoutMethod || "Not triggered"}).`,
    });
  } else {
    for (const tid of ga4Ids) {
      const matches = ga4Events.filter(
        (e) =>
          e.tid === tid &&
          e.event === "begin_checkout" &&
          matchesStageAndAction(e, "checkout", checkoutActionId)
      );
      const res = summarizeEvents(matches);
      rows.push({
        stage: "checkout",
        action: `Checkout reached (${checkoutMethod})`,
        destination: "GA4",
        pixelId: tid,
        expectedEvent: "begin_checkout",
        ...res,
      });
    }
    for (const pid of metaIds) {
      const matches = metaEvents.filter(
        (e) =>
          e.pixelId === pid &&
          e.event === "InitiateCheckout" &&
          matchesStageAndAction(e, "checkout", checkoutActionId)
      );
      const res = summarizeEvents(matches);
      rows.push({
        stage: "checkout",
        action: `Checkout reached (${checkoutMethod})`,
        destination: "Meta Pixel",
        pixelId: pid,
        expectedEvent: "InitiateCheckout",
        ...res,
      });
    }
  }

  return rows;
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

/**
 * Canonical Coverage & Verdict Evaluator (strict parity with app/src/lib/diagnostics.ts):
 * Drives the scanner result, Proof Card PNG, and standalone CLI output from the exact
 * same eventMatrix, checkout HTTP status, and per-stage evidence rules as the web report.
 */
export function evaluateResultCoverage(result = {}) {
  const siteType = result.siteType === "website" ? "website" : "ecommerce";
  const botBlocked = Boolean(result.botBlocked);
  const criticalBugs = Array.isArray(result.criticalBugs) ? result.criticalBugs : [];
  const rawWarnings = Array.isArray(result.warnings) ? result.warnings : [];
  const criticalCount = criticalBugs.length;

  const matrix = Array.isArray(result.eventMatrix) ? result.eventMatrix : [];
  const hasMatrix = matrix.length > 0;
  const primaryMatrixRows = matrix.filter(
    (r) => r && (r.destination === "GA4" || r.destination === "Meta Pixel")
  );
  const homepageMatrixRows = primaryMatrixRows.filter((r) => r.stage === "homepage");
  const productMatrixRows = primaryMatrixRows.filter((r) => r.stage === "product_page");
  const cartMatrixRows = primaryMatrixRows.filter((r) => r.stage === "add_to_cart");
  const checkoutMatrixRows = primaryMatrixRows.filter((r) => r.stage === "checkout");

  const unconfirmedHomepageRows = homepageMatrixRows.filter((r) => r.status !== "verified");
  const unconfirmedProductRows = productMatrixRows.filter((r) => r.status !== "verified");
  const unconfirmedCartRows = cartMatrixRows.filter((r) => r.status !== "verified");
  const unconfirmedCheckoutRows = checkoutMatrixRows.filter((r) => r.status !== "verified");

  const primaryTagHitCount =
    Number(result.ga4HitCount || 0) +
    Number(result.metaHitCount || 0) +
    Number(result.tiktokHitCount || 0);
  const totalTagHitCount =
    primaryTagHitCount +
    Number(result.googleAdsHitCount || 0) +
    Number(result.pinterestHitCount || 0) +
    Number(result.snapchatHitCount || 0) +
    Number(result.klaviyoHitCount || 0) +
    Number(result.linkedinHitCount || 0);

  const matrixHasVerifiedPrimary = primaryMatrixRows.some((r) => r.status === "verified");
  const primaryPixelsDetected = Boolean(
    primaryTagHitCount > 0 &&
      (!hasMatrix ||
        primaryMatrixRows.length === 0 ||
        matrixHasVerifiedPrimary ||
        Number(result.tiktokHitCount || 0) > 0)
  );
  const pixelsDetected = Boolean(
    totalTagHitCount > 0 ||
      (result.ga4Ids?.length || 0) > 0 ||
      (result.metaIds?.length || 0) > 0 ||
      (result.tiktokIds?.length || 0) > 0 ||
      (result.googleAdsIds?.length || 0) > 0 ||
      (result.pinterestIds?.length || 0) > 0 ||
      (result.snapchatIds?.length || 0) > 0 ||
      (result.klaviyoIds?.length || 0) > 0 ||
      (result.linkedinIds?.length || 0) > 0
  );

  const productPageVerified = Boolean(result.productFound);
  const secondaryPageVerified = Boolean(result.secondaryPageVerified);
  const cartMutationVerified = Boolean(result.atcConfirmed);
  const checkoutHttpFailed = Boolean(
    (typeof result.checkoutHttpStatus === "number" && result.checkoutHttpStatus >= 400) ||
      /returned HTTP [45]\d\d/i.test(String(result.checkoutMethod || ""))
  );
  const checkoutTimedOut = Boolean(
    !checkoutHttpFailed &&
      (result.checkoutState === "timed_out" ||
        /timed out loading/i.test(String(result.checkoutMethod || "")))
  );
  const checkoutUnavailableFailed = Boolean(
    result.checkoutState === "failed" ||
      /unavailable|without (?:a rendered checkout view|usable checkout controls|interactive checkout controls)|loading shell|verfügbar|failed to load/i.test(
        String(result.checkoutMethod || "")
      )
  );
  const checkoutFailed = checkoutHttpFailed || checkoutUnavailableFailed;
  const checkoutBlocked = Boolean(
    !checkoutFailed &&
      !checkoutTimedOut &&
      (result.checkoutState === "blocked" ||
        result.checkoutGate === "otp_login_required" ||
        result.checkoutGate === "blocking_dialog" ||
        /otp\s*\/\s*login\s*gate|blocking_dialog|modal dialog covering/i.test(
          String(result.checkoutMethod || "")
        ))
  );
  const checkoutInitiated =
    Boolean(result.checkoutConfirmed) && !checkoutFailed && !checkoutBlocked && !checkoutTimedOut;
  const checkoutAttemptedNotReached = Boolean(
    !checkoutInitiated &&
      !checkoutFailed &&
      !checkoutBlocked &&
      !checkoutTimedOut &&
      (result.checkoutState === "attempted_not_reached" ||
        result.checkoutAttempted === true ||
        result.checkoutBeaconObserved === true ||
        /not reached|stayed on prior page|remained on screen|did not open/i.test(
          String(result.checkoutMethod || "")
        ))
  );

  const warningCodes = rawWarnings.map((w) =>
    typeof w === "string" ? w.split(":")[0].trim() : String(w?.code || "")
  );
  const missingCartWarnings = warningCodes.filter(
    (c) => c === "GA4_ADD_TO_CART_NOT_FIRING" || c === "META_ADD_TO_CART_NOT_FIRING"
  );
  const missingCheckoutWarnings = warningCodes.filter(
    (c) => c === "GA4_BEGIN_CHECKOUT_NOT_FIRING" || c === "META_INITIATECHECKOUT_NOT_FIRING"
  );

  const hasUnconfirmedHomepageSignal = unconfirmedHomepageRows.length > 0;
  const hasUnconfirmedProductSignal = unconfirmedProductRows.length > 0;
  const hasMissingCartSignal = missingCartWarnings.length > 0 || unconfirmedCartRows.length > 0;
  const hasUnconfirmedCheckoutSignal =
    checkoutInitiated &&
    (missingCheckoutWarnings.length > 0 ||
      unconfirmedCheckoutRows.length > 0 ||
      (checkoutMatrixRows.length > 0 && !checkoutMatrixRows.some((r) => r.status === "verified")));
  const checkoutEventsVerified = checkoutInitiated && !hasUnconfirmedCheckoutSignal;

  const formatRow = (r) =>
    `${r.destination} ${r.expectedEvent}${r.pixelId ? ` (${r.pixelId})` : ""}: ${
      r.status === "attempted"
        ? r.evidence || "request sent without confirmed terminal 2xx response"
        : r.status === "failed"
          ? r.evidence || "collector returned an error"
          : "not observed"
    }`;

  if (botBlocked) {
    return {
      verdict: "unverified",
      headline: "BOT PROTECTION DETECTED · VERIFY IN CHROME EXTENSION",
      explanation: `${result.domain || "This store"} presented an automated bot/WAF challenge (${result.botBlockReason || "Cloudflare / WAF"}), preventing external headless Chromium from loading storefront scripts. Verify live tags inside the PixelWarden Chrome Extension in your own browser session.`,
      missingSteps: [result.botBlockReason || "Automated WAF / CAPTCHA challenge"],
      checkoutInitiated: false,
    };
  }

  const missingSteps = [];
  if (!pixelsDetected) {
    missingSteps.push(
      "No accepted GA4, Meta, Google Ads, TikTok, Pinterest, Snapchat, Klaviyo, or LinkedIn tracking requests observed"
    );
  } else if (!primaryPixelsDetected) {
    missingSteps.push(
      "No primary GA4 or Meta Pixel request received a confirmed terminal HTTP 2xx response (or only secondary beacons fired)"
    );
  }
  if (hasUnconfirmedHomepageSignal) {
    missingSteps.push(`Homepage signal unconfirmed — ${unconfirmedHomepageRows.map(formatRow).join("; ")}`);
  }
  if (siteType === "website") {
    if (!secondaryPageVerified) missingSteps.push("Secondary internal page navigation was not verified");
  } else {
    if (!productPageVerified) missingSteps.push("No ecommerce product page URL discovered");
    if (hasUnconfirmedProductSignal) {
      missingSteps.push(`Product page signal unconfirmed — ${unconfirmedProductRows.map(formatRow).join("; ")}`);
    }
    if (!cartMutationVerified) missingSteps.push("Add-to-Cart mutation was not confirmed");
    if (unconfirmedCartRows.length > 0) {
      missingSteps.push(`Cart signal unconfirmed — ${unconfirmedCartRows.map(formatRow).join("; ")}`);
    } else if (missingCartWarnings.length > 0) {
      missingSteps.push(`Cart tracking warning: ${missingCartWarnings.join(", ")}`);
    }
    if (checkoutFailed) {
      missingSteps.push(
        result.checkoutMethod ||
          `Checkout failed to load (${result.checkoutHttpStatus ? `HTTP ${result.checkoutHttpStatus}` : "unavailable"})`
      );
    } else if (checkoutTimedOut) {
      missingSteps.push(
        result.checkoutMethod ||
          "Checkout form timed out while loading (still hydrating past observation window)"
      );
    } else if (checkoutBlocked) {
      missingSteps.push(
        result.checkoutGate === "blocking_dialog"
          ? result.checkoutMethod || "Checkout controls were covered by a blocking modal dialog"
          : "Checkout attempted, but blocked by storefront login / OTP gate (verify in Chrome Extension)"
      );
    } else if (checkoutAttemptedNotReached) {
      missingSteps.push(
        result.checkoutMethod ||
          "Checkout was attempted, but a rendered checkout view did not open"
      );
    } else if (!checkoutInitiated) {
      missingSteps.push("Checkout initiation was not tested automatically");
    } else if (hasUnconfirmedCheckoutSignal) {
      missingSteps.push(
        unconfirmedCheckoutRows.length > 0
          ? `Checkout signal unconfirmed — ${unconfirmedCheckoutRows.map(formatRow).join("; ")}`
          : `Checkout tracking warning: ${missingCheckoutWarnings.join(", ")}`
      );
    }
  }

  if (criticalCount > 0) {
    return {
      verdict: "fail",
      headline: `FAIL · ${criticalCount} CRITICAL ${criticalCount === 1 ? "ISSUE" : "ISSUES"}`,
      explanation: "Confirmed high-impact tracking defects were captured during live browser execution.",
      missingSteps,
      checkoutInitiated: checkoutEventsVerified,
    };
  }

  if (siteType === "website") {
    if (primaryPixelsDetected && secondaryPageVerified && !hasUnconfirmedHomepageSignal) {
      return {
        verdict: "pass",
        headline: "0 CRITICAL ISSUES · VERIFIED SCOPE",
        explanation:
          "PixelWarden verified your landing page, cookie consent transitions, and multi-page navigation across accepted browser tags with 0 critical issues detected.",
        missingSteps: [],
        checkoutInitiated: false,
      };
    }
    if (pixelsDetected) {
      return {
        verdict: "partial",
        headline: !primaryPixelsDetected
          ? "PARTIAL CHECK · UNCONFIRMED COLLECTOR OR SECONDARY TAGS"
          : hasUnconfirmedHomepageSignal
            ? "PARTIAL CHECK · HOMEPAGE SIGNAL UNCONFIRMED"
            : "PARTIAL CHECK · SINGLE PAGE VERIFIED",
        explanation: !primaryPixelsDetected
          ? "Requests were observed without a confirmed terminal HTTP 2xx primary GA4 or Meta Pixel response (or only secondary ad beacons fired)."
          : hasUnconfirmedHomepageSignal
            ? `One or more homepage page_view/PageView signals were missing or lacked a confirmed HTTP 2xx collector response (${unconfirmedHomepageRows.map(formatRow).join("; ")}).`
            : "Tracking tags fired cleanly on the landing page with zero critical issues, but a secondary internal page could not be verified automatically.",
        missingSteps,
        checkoutInitiated: false,
      };
    }
    return {
      verdict: "unverified",
      headline: "NO TRACKING TAGS OBSERVED",
      explanation:
        "PixelWarden loaded this website cleanly, but no accepted GA4, Meta, Google Ads, LinkedIn, TikTok, Pinterest, Snapchat, or Klaviyo network beacons were observed.",
      missingSteps,
      checkoutInitiated: false,
    };
  }

  if (
    primaryPixelsDetected &&
    !hasUnconfirmedHomepageSignal &&
    !hasUnconfirmedProductSignal &&
    productPageVerified &&
    cartMutationVerified &&
    !hasMissingCartSignal &&
    !checkoutFailed &&
    !checkoutTimedOut &&
    !checkoutBlocked &&
    !checkoutAttemptedNotReached &&
    !hasUnconfirmedCheckoutSignal
  ) {
    return {
      verdict: "pass",
      headline: checkoutEventsVerified
        ? "0 CRITICAL ISSUES · FULL FUNNEL VERIFIED"
        : "0 CRITICAL ISSUES · CART FUNNEL VERIFIED",
      explanation: checkoutEventsVerified
        ? "Homepage, consent banner, product page, confirmed Add-to-Cart, and checkout initiation all passed with confirmed HTTP 2xx browser beacons and 0 critical issues."
        : "Homepage, consent banner, product page, and confirmed Add-to-Cart passed with confirmed HTTP 2xx browser beacons and 0 critical issues. Checkout wasn't tested automatically.",
      missingSteps: checkoutEventsVerified ? [] : ["Checkout wasn't tested automatically"],
      checkoutInitiated: checkoutEventsVerified,
    };
  }

  if (pixelsDetected) {
    const headline = checkoutFailed
      ? "PARTIAL CHECK · CHECKOUT FAILED TO LOAD"
      : checkoutTimedOut
        ? "PARTIAL CHECK · CHECKOUT TIMED OUT LOADING"
        : checkoutBlocked
          ? result.checkoutGate === "blocking_dialog"
            ? "PARTIAL CHECK · CHECKOUT BLOCKED BY MODAL DIALOG"
            : "PARTIAL CHECK · CHECKOUT BLOCKED BY LOGIN GATE"
          : checkoutAttemptedNotReached
            ? "PARTIAL CHECK · CHECKOUT ATTEMPTED BUT NOT REACHED"
            : hasUnconfirmedCheckoutSignal
              ? "PARTIAL CHECK · CHECKOUT SIGNAL UNCONFIRMED"
              : hasMissingCartSignal
                ? "PARTIAL CHECK · CART SIGNAL UNCONFIRMED"
                : hasUnconfirmedHomepageSignal
                  ? "PARTIAL CHECK · HOMEPAGE SIGNAL UNCONFIRMED"
                  : hasUnconfirmedProductSignal
                    ? "PARTIAL CHECK · PRODUCT SIGNAL UNCONFIRMED"
                    : !primaryPixelsDetected
                      ? "PARTIAL CHECK · UNCONFIRMED COLLECTOR OR SECONDARY TAGS"
                      : "PARTIAL CHECK · INCOMPLETE FUNNEL COVERAGE";

    const explanation = checkoutFailed
      ? `Checkout was attempted, but failed to render interactive checkout controls (${result.checkoutMethod || `HTTP ${result.checkoutHttpStatus || "error"}`}), so checkout tracking could not be verified.`
      : checkoutTimedOut
        ? `Checkout was attempted, but the checkout form remained in a loading state past the observation timeout (${result.checkoutMethod || "still loading"}), so checkout tracking could not be confirmed.`
        : checkoutBlocked
          ? result.checkoutGate === "blocking_dialog"
            ? `Checkout was attempted, but a blocking modal dialog covered the checkout controls (${result.checkoutMethod || "blocking overlay"}), preventing verified checkout interaction.`
            : "Homepage, consent banner, product page, and confirmed Add-to-Cart passed, but checkout was attempted and blocked by a storefront login/OTP gate. Use the Chrome Extension in a signed-in session to complete checkout verification."
          : checkoutAttemptedNotReached
          ? `Checkout was attempted, but the browser did not open a rendered checkout view (${result.checkoutMethod || "stayed on prior page"}), so checkout tracking could not be confirmed.`
          : hasUnconfirmedCheckoutSignal
            ? `Checkout was reached, but one or more expected checkout events were missing or lacked a confirmed terminal HTTP 2xx collector response (${
                unconfirmedCheckoutRows.length > 0
                  ? unconfirmedCheckoutRows.map(formatRow).join("; ")
                  : missingCheckoutWarnings.join(", ")
              }).`
            : hasMissingCartSignal
              ? `Cart mutation was confirmed, but one or more expected cart events were missing or lacked a confirmed terminal HTTP 2xx response (${
                  unconfirmedCartRows.length > 0
                    ? unconfirmedCartRows.map(formatRow).join("; ")
                    : missingCartWarnings.join(", ")
                }).`
              : hasUnconfirmedHomepageSignal
                ? `One or more expected homepage page_view/PageView signals were not verified with a confirmed HTTP 2xx response (${unconfirmedHomepageRows.map(formatRow).join("; ")}).`
                : hasUnconfirmedProductSignal
                  ? `One or more expected product page events (view_item / ViewContent) were missing or lacked a confirmed terminal HTTP 2xx collector response (${unconfirmedProductRows.map(formatRow).join("; ")}).`
                  : !primaryPixelsDetected
                    ? "No primary GA4 or Meta Pixel request received a confirmed terminal HTTP 2xx response (or only secondary beacons fired)."
                    : "Tracking tags were observed on loaded pages with 0 critical issues so far, but full product & Add-to-Cart funnel coverage could not be verified automatically.";

    return {
      verdict: "partial",
      headline,
      explanation,
      missingSteps,
      checkoutInitiated: checkoutEventsVerified,
    };
  }

  if (checkoutInitiated || cartMutationVerified || productPageVerified) {
    const reachedLabel = checkoutInitiated
      ? "CHECKOUT REACHED · NO TRACKING SIGNALS OBSERVED"
      : cartMutationVerified
        ? "CART CONFIRMED · NO TRACKING SIGNALS OBSERVED"
        : "PRODUCT REACHED · NO TRACKING SIGNALS OBSERVED";
    const reachedSteps = [];
    if (productPageVerified) reachedSteps.push("product page");
    if (cartMutationVerified) reachedSteps.push("confirmed add-to-cart");
    if (checkoutInitiated) reachedSteps.push("checkout");
    return {
      verdict: "unverified",
      headline: reachedLabel,
      explanation: `Storefront funnel reached (${reachedSteps.join(" -> ")}), but zero accepted GA4, Meta, or ad-pixel requests were observed in this browser session.`,
      missingSteps,
      checkoutInitiated,
    };
  }

  return {
    verdict: "unverified",
    headline: "NOT TESTED · NO PIXELS OR FUNNEL OBSERVED",
    explanation:
      "No accepted ad or analytics tracking traffic and no verified store checkout funnel were observed on this domain.",
    missingSteps,
    checkoutInitiated: false,
  };
}
