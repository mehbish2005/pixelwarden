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

  const spBase = urlObj.searchParams;
  const tidBase = spBase.get("tid") || "";
  const isGA4 =
    (urlObj.pathname.includes("/g/collect") ||
      urlObj.pathname.endsWith("/collect")) &&
    (spBase.get("v") === "2" || tidBase.startsWith("G-"));

  if (!isGA4) return events;
  // Ignore Google Ads (AW-...) hits unless they are GA4 (G-...)
  if (tidBase && !tidBase.startsWith("G-")) return events;

  const extractEvent = (sp, isBatch) => {
    const en = sp.get("en");
    if (!en) return null;
    const tid = sp.get("tid") || tidBase || "UNKNOWN";
    if (!tid.startsWith("G-")) return null;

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

/**
 * Zero-False-Positive Stage Analyzer
 *
 * @param {object} ctx
 * @param {'homepage'|'product_page'|'add_to_cart'} ctx.stage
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

  // 4. E-Commerce Product Page & Add-to-Cart Schema + Duplicate Checks
  if (stage === "product_page" || stage === "add_to_cart") {
    const targetMetaEv = stage === "product_page" ? "ViewContent" : "AddToCart";
    const targetGa4Ev = stage === "product_page" ? "view_item" : "add_to_cart";

    const mEvents = metaEvents.filter((e) => e.event === targetMetaEv);
    const gEvents = ga4Events.filter((e) => e.event === targetGa4Ev);

    // 4a. Meta value / currency / content_ids validation
    for (const e of mEvents) {
      const valCheck = validatePriceValue(e.value);
      const missingCurrency = !e.currency || !/^[A-Z]{3}$/i.test(e.currency.trim());
      if (!valCheck.valid || missingCurrency) {
        const isAtc = stage === "add_to_cart";
        const targetList = isAtc ? criticalBugs : warnings;
        targetList.push({
          code: `META_${targetMetaEv.toUpperCase()}_INVALID_REVENUE`,
          stage,
          url: pageUrl,
          pixelId: e.pixelId,
          severity: isAtc ? "critical" : "warning",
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

    // 4b. Meta duplicate ViewContent / AddToCart on same pixelId
    const mByPixel = new Map();
    for (const e of mEvents) {
      const arr = mByPixel.get(e.pixelId) || [];
      arr.push(e);
      mByPixel.set(e.pixelId, arr);
    }
    for (const [pixelId, arr] of mByPixel.entries()) {
      if (arr.length >= 2) {
        // Check if different eid or missing eid (cannot be deduplicated by Meta!)
        const eids = arr.map((x) => x.eventId).filter(Boolean);
        const allIdenticalEid = eids.length === arr.length && new Set(eids).size === 1;
        if (!allIdenticalEid) {
          const isAtc = stage === "add_to_cart";
          const targetList = isAtc ? criticalBugs : warnings;
          targetList.push({
            code: `META_DUPLICATE_${targetMetaEv.toUpperCase()}`,
            stage,
            url: pageUrl,
            pixelId,
            severity: isAtc ? "critical" : "warning",
            detail: `Meta Pixel (${pixelId}) fired ${targetMetaEv} ${arr.length}x on a single ${stage} action without matching event_id deduplication`,
          });
        }
      }
    }

    // 4c. GA4 view_item / add_to_cart revenue & currency validation (checks epn.value, ep.value, AND pr1 item price; checks cu AND ep.currency!)
    for (const e of gEvents) {
      const valToCheck = e.value !== "" ? e.value : e.itemPrice;
      const valCheck = validatePriceValue(valToCheck);
      const missingCurrency = !e.currency || !/^[A-Z]{3}$/i.test(e.currency.trim());
      if (!valCheck.valid || missingCurrency) {
        const isAtc = stage === "add_to_cart";
        const targetList = isAtc ? criticalBugs : warnings;
        targetList.push({
          code: `GA4_${targetGa4Ev.toUpperCase()}_INVALID_REVENUE`,
          stage,
          url: pageUrl,
          pixelId: e.tid,
          severity: isAtc ? "critical" : "warning",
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

    // 4d. GA4 duplicate view_item / add_to_cart on same tid
    const gByTid = new Map();
    for (const e of gEvents) {
      gByTid.set(e.tid, (gByTid.get(e.tid) || 0) + 1);
    }
    for (const [tid, count] of gByTid.entries()) {
      if (count >= 2) {
        const isAtc = stage === "add_to_cart";
        const targetList = isAtc ? criticalBugs : warnings;
        targetList.push({
          code: `GA4_DUPLICATE_${targetGa4Ev.toUpperCase()}`,
          stage,
          url: pageUrl,
          pixelId: tid,
          severity: isAtc ? "critical" : "warning",
          detail: `GA4 (${tid}) fired ${targetGa4Ev} ${count}x on a single ${stage} action`,
        });
      }
    }

    // 4e & 4f (dataLayer drop + ATC silence) are evaluated in evaluateFunnelIntegrity()
    // across the full product+ATC window so delayed 5s GA4 batches NEVER trigger false positives.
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
  siteHasGA4 = false,
  siteHasMeta = false,
  botSignalDetected = false,
}) {
  const findings = [];
  const ga4EventNames = new Set(allProductGa4Events.map((e) => e.event));
  const metaEventNames = new Set(allProductMetaEvents.map((e) => e.event));
  const prodDl = new Set(productDataLayerEvents.map((s) => String(s).toLowerCase()));
  const atcDl = new Set(atcDataLayerEvents.map((s) => String(s).toLowerCase()));

  const BOT_EVENT_RE = /(bot_detect|bot_challenge|captcha|turnstile|perimeterx|datadome|px_captcha|akamai_bot)/i;
  const observedBotSignal =
    Boolean(botSignalDetected) ||
    [...ga4EventNames, ...prodDl, ...atcDl].some((ev) => BOT_EVENT_RE.test(String(ev || "")));

  if (siteHasGA4 && prodDl.has("view_item") && !ga4EventNames.has("view_item")) {
    findings.push({
      code: "DATALAYER_VIEW_ITEM_DROPPED",
      stage: "product_page",
      severity: "critical",
      url: productUrl,
      detail: `window.dataLayer pushed "view_item", GA4 is active on this site, but ZERO GA4 view_item network request fired after full flush`,
    });
  }

  if (cartMutationConfirmed) {
    if (siteHasGA4 && !ga4EventNames.has("add_to_cart")) {
      if (atcDl.has("add_to_cart")) {
        findings.push({
          code: "DATALAYER_ADD_TO_CART_DROPPED",
          stage: "add_to_cart",
          severity: "critical",
          url: productUrl,
          detail: `window.dataLayer pushed "add_to_cart" after verified cart mutation, GA4 is active, but ZERO GA4 add_to_cart network request fired`,
        });
      } else {
        findings.push({
          code: "GA4_ADD_TO_CART_NOT_FIRING",
          stage: "add_to_cart",
          severity: "warning",
          url: productUrl,
          detail: observedBotSignal
            ? `Browser GA4 add_to_cart was not observed after verified cart mutation, and anti-bot telemetry (bot_detected) fired during this session. Verify on a repeat run or server-side GTM before treating as a fault.`
            : `Browser-side GA4 add_to_cart was not observed after verified cart mutation (GA4 is active on site). Verify whether server-side GTM handles this event or if the browser cart trigger dropped.`,
        });
      }
    }

    if (siteHasMeta && !metaEventNames.has("AddToCart")) {
      findings.push({
        code: "META_ADD_TO_CART_NOT_FIRING",
        stage: "add_to_cart",
        severity: "warning",
        url: productUrl,
        detail: observedBotSignal
          ? `Browser Meta AddToCart was not observed after verified cart mutation, and anti-bot telemetry (bot_detected) fired during this session. External checks cannot observe server-side CAPI — verify via Meta Events Manager or repeat run.`
          : `Browser-side Meta AddToCart was not observed after verified cart mutation (Meta Pixel is active on site). External browser checks cannot see server-side CAPI — confirm whether CAPI covers AddToCart or if the browser trigger dropped.`,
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
