import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { chromium } from "playwright-core";
import {
  parseGA4Request,
  parseMetaRequest,
  parseTikTokRequest,
  parseGoogleAdsRequest,
  parsePinterestRequest,
  parseSnapchatRequest,
  parseKlaviyoRequest,
  parseLinkedInRequest,
  analyzeStage,
  evaluateConsentCompliance,
  evaluateFunnelIntegrity,
  buildEventVerificationMatrix,
  evaluateResultCoverage,
  deduplicateFindings,
  summarizeMetaEventIdCoverage,
} from "./parsers.mjs";
import { checkScannerRouteSafety } from "./ssrf-guard.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, "..");
const args = process.argv.slice(2);
const targetArg = args.find((a) => !a.startsWith("--"));
const concArg = args.find((a) => a.startsWith("--concurrency="));
const outArg = args.find((a) => a.startsWith("--out="));
const SKIP_PROOF_CLI = args.includes("--skip-proof");
const CONCURRENCY = Math.max(1, Math.min(6, parseInt(concArg?.split("=")[1] || "1", 10) || 1));
const OUT_PREFIX = outArg ? outArg.split("=")[1] : "scan_results";

/**
 * Event-driven settle waiter: replaces blind fixed sleeps with immediate evidence wakeup
 * while guaranteeing a minimum quiet window so fast bursts and duplicates aren't truncated.
 */
async function waitUntilSettled(
  page,
  {
    isReady = () => false,
    minMs = 600,
    maxMs = 3000,
    quietMs = 600,
    getLastEventAt = () => 0,
    pollMs = 120,
  }
) {
  const start = Date.now();
  while (Date.now() - start < maxMs) {
    const elapsed = Date.now() - start;
    const lastEv = getLastEventAt();
    const quiet = lastEv > 0 ? Date.now() - lastEv : elapsed;
    if (elapsed >= minMs && isReady() && quiet >= quietMs) {
      return { settledEarly: true, elapsedMs: elapsed };
    }
    await page.waitForTimeout(pollMs);
  }
  return { settledEarly: false, elapsedMs: Date.now() - start };
}

const TARGETS_CSV = targetArg
  ? path.resolve(process.cwd(), targetArg)
  : path.join(__dirname, "targets.csv");
const REPORTS_DIR = path.join(ROOT_DIR, "reports");
const SCREENSHOTS_DIR = path.join(REPORTS_DIR, "screenshots");

fs.mkdirSync(SCREENSHOTS_DIR, { recursive: true });

function parseCsvTargets(filePath) {
  const raw = fs.readFileSync(filePath, "utf8").trim();
  const lines = raw.split(/\r?\n/).filter(Boolean);
  if (lines.length <= 1) return [];
  const rows = [];
  for (let i = 1; i < lines.length; i++) {
    const parts = lines[i].split(",").map((s) => s.trim().replace(/^"|"$/g, ""));
    const rawCol0 = parts[0] || "";
    if (!rawCol0) continue;
    const rawTargetUrl = parts[3] || (/^https?:\/\//i.test(rawCol0) ? rawCol0 : "");
    let domain = rawCol0;
    if (/^https?:\/\//i.test(rawCol0)) {
      try {
        domain = new URL(rawCol0).hostname.replace(/^www\./i, "").toLowerCase();
      } catch {
        domain = rawCol0.replace(/^https?:\/\//i, "").replace(/\/.*$/, "").trim();
      }
    } else {
      domain = rawCol0.replace(/^https?:\/\//i, "").replace(/\/.*$/, "").trim();
    }
    const pinnedProductUrl = parts[2] || "";
    rows.push({ domain, notes: parts[1] || "", pinnedProductUrl, targetUrl: rawTargetUrl });
  }
  return rows;
}

/**
 * Validate a cart mutation HTTP response body so:
 * - Shopify Ajax `POST /cart/add.js` 200 with valid item/cart JSON is CONFIRMED
 * - GraphQL 200 with `errors` or `userErrors` or `cart: null` (e.g. out of stock) is REJECTED
 * - WooCommerce `{ error: true }` or Shopify `{ status: 422 }` is REJECTED
 */
export function validateCartApiResponse({ url, status, text = "", isGraphql = false }) {
  if (status < 200 || status >= 300) {
    return { confirmed: false, rejected: true, reason: `HTTP ${status}` };
  }
  const trimmed = String(text || "").trim();
  if (!trimmed) {
    // HTTP 204 No Content or empty 200 NEVER confirms a cart addition on its own!
    // Require authoritative before/after `/cart.js` delta or verified non-empty cart state.
    return {
      confirmed: false,
      rejected: isGraphql,
      ambiguous: !isGraphql,
      reason: status === 204 ? "HTTP 204 empty body" : "empty_body",
    };
  }

  let json = null;
  if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
    try {
      json = JSON.parse(trimmed);
    } catch {
      return { confirmed: false, rejected: false, ambiguous: true, reason: "non_json" };
    }
  }

  if (isGraphql) {
    if (!json || typeof json !== "object") {
      return { confirmed: false, rejected: true, reason: "GraphQL response was not valid JSON" };
    }
    if (Array.isArray(json.errors) && json.errors.length > 0) {
      const msg = json.errors[0]?.message || "GraphQL error";
      return { confirmed: false, rejected: true, reason: `GraphQL errors: ${String(msg).slice(0, 120)}` };
    }
    const data = json.data;
    if (!data || typeof data !== "object") {
      return { confirmed: false, rejected: true, reason: "GraphQL response missing data" };
    }
    let foundConfirmedCart = false;
    for (const val of Object.values(data)) {
      if (!val || typeof val !== "object") continue;
      if (Array.isArray(val.userErrors) && val.userErrors.length > 0) {
        const msg = val.userErrors[0]?.message || "userErrors present";
        return {
          confirmed: false,
          rejected: true,
          reason: `GraphQL userErrors: ${String(msg).slice(0, 120)}`,
        };
      }
      if (Array.isArray(val.errors) && val.errors.length > 0) {
        const msg = val.errors[0]?.message || "mutation errors present";
        return {
          confirmed: false,
          rejected: true,
          reason: `GraphQL errors: ${String(msg).slice(0, 120)}`,
        };
      }
      if (Object.prototype.hasOwnProperty.call(val, "cart")) {
        if (!val.cart || typeof val.cart !== "object") {
          return { confirmed: false, rejected: true, reason: "GraphQL returned cart: null" };
        }
        const totalQty = Number(val.cart.totalQuantity ?? val.cart.total_quantity ?? NaN);
        const linesEdges = val.cart.lines?.edges || val.cart.lines?.nodes || val.cart.items;
        // Strictly reject zero-item carts even when `cart.id` exists!
        if (Number.isFinite(totalQty) && totalQty <= 0) {
          return { confirmed: false, rejected: true, reason: "GraphQL cart has totalQuantity 0" };
        }
        if (Array.isArray(linesEdges) && linesEdges.length === 0) {
          return { confirmed: false, rejected: true, reason: "GraphQL cart has 0 line items" };
        }
        const hasPositiveLine =
          Array.isArray(linesEdges) &&
          linesEdges.some((edge) => {
            const node = edge?.node || edge;
            const q = Number(node?.quantity ?? 1);
            return !Number.isFinite(q) || q > 0;
          });
        if ((Number.isFinite(totalQty) && totalQty > 0) || hasPositiveLine) {
          foundConfirmedCart = true;
        } else {
          return { confirmed: false, rejected: true, reason: "GraphQL cart has 0 verified items" };
        }
      } else if (Array.isArray(val.items) && val.items.length > 0) {
        const hasPositiveItem = val.items.some((it) => Number(it?.quantity ?? 1) > 0);
        if (hasPositiveItem) foundConfirmedCart = true;
        else return { confirmed: false, rejected: true, reason: "GraphQL items had quantity 0" };
      }
    }
    return foundConfirmedCart
      ? { confirmed: true, rejected: false, reason: "graphql_cart_confirmed" }
      : { confirmed: false, rejected: true, reason: "GraphQL mutation returned no cart item confirmation" };
  }

  // Non-GraphQL JSON (Shopify /cart/add.js, WooCommerce wc-ajax, BigCommerce, custom REST)
  if (json && typeof json === "object") {
    if (json.error === true || (typeof json.status === "number" && json.status >= 400)) {
      return {
        confirmed: false,
        rejected: true,
        reason: String(json.description || json.message || "Cart API returned error payload").slice(0, 120),
      };
    }
    if (typeof json.quantity === "number" && json.quantity <= 0) {
      return { confirmed: false, rejected: true, reason: "Cart API returned quantity 0" };
    }
    if (typeof json.item_count === "number" && json.item_count <= 0) {
      return { confirmed: false, rejected: true, reason: "Cart API returned item_count 0" };
    }
    if (
      Array.isArray(json.items) &&
      json.items.length === 0 &&
      !json.id &&
      !json.variant_id &&
      !json.key
    ) {
      return { confirmed: false, rejected: true, reason: "Cart API returned empty items array" };
    }
    const cartObj = json.cart && typeof json.cart === "object" ? json.cart : null;
    if (cartObj) {
      const cQty = Number(cartObj.item_count ?? cartObj.totalQuantity ?? cartObj.total_quantity ?? NaN);
      const cLines = cartObj.items || cartObj.lines?.edges || cartObj.lines?.nodes;
      if ((Number.isFinite(cQty) && cQty <= 0) || (Array.isArray(cLines) && cLines.length === 0)) {
        return { confirmed: false, rejected: true, reason: "Cart API returned empty cart object" };
      }
      if ((Number.isFinite(cQty) && cQty > 0) || (Array.isArray(cLines) && cLines.length > 0)) {
        return { confirmed: true, rejected: false, reason: "cart_api_json_confirmed" };
      }
    }
    if (
      json.id ||
      json.variant_id ||
      json.key ||
      json.product_id ||
      json.cart_hash ||
      json.fragments ||
      (Array.isArray(json.items) && json.items.length > 0) ||
      (typeof json.item_count === "number" && json.item_count > 0) ||
      json.success === true
    ) {
      return { confirmed: true, rejected: false, reason: "cart_api_json_confirmed" };
    }
    return { confirmed: false, rejected: false, ambiguous: true, reason: "ambiguous_cart_json" };
  }

  // HTML or redirect response from non-AJAX form POST /cart/add -> verify via cart state delta / cart page
  return {
    confirmed: false,
    rejected: false,
    ambiguous: true,
    reason: "non_json_2xx",
  };
}

/**
 * Shopify Guaranteed In-Stock SKU Discovery via `/products.json?limit=15`:
 * Finds a real, available, positive-priced physical product (skipping gift cards,
 * warranties, samples, pre-order/sold-out hero launches) in ~150ms.
 */
async function findShopifyInStockProductUrl(page, excludePath = "") {
  try {
    return await page.evaluate(async (skipPath) => {
      try {
        const res = await fetch("/products.json?limit=15", {
          credentials: "same-origin",
          cache: "no-store",
        });
        if (!res.ok) return "";
        const data = await res.json();
        const products = Array.isArray(data?.products) ? data.products : [];
        const badSlug =
          /(gift[-_]?card|e[-_]?gift|digital[-_]?gift|sample|warranty|shipping[-_]?protection|route[-_]?protection|donation|tip|pre[-_]?order|coming[-_]?soon|deposit|waitlist)/i;
        for (const p of products) {
          if (!p?.handle || badSlug.test(p.handle) || badSlug.test(p.title || "")) continue;
          const candidatePath = `/products/${p.handle}`;
          if (skipPath && skipPath.toLowerCase().includes(candidatePath.toLowerCase())) continue;
          const variants = Array.isArray(p.variants) ? p.variants : [];
          const hasInStock = variants.some(
            (v) => v && v.available === true && Number(v.price) > 0
          );
          if (hasInStock) {
            return `${location.origin}${candidatePath}`;
          }
        }
        return "";
      } catch {
        return "";
      }
    }, excludePath);
  } catch {
    return "";
  }
}

/**
 * Snapshot Shopify `/cart.js` item_count cleanly in-page (returns null on non-Shopify sites).
 */
async function readShopifyCartItemCount(page) {
  try {
    return await page.evaluate(async () => {
      try {
        const res = await fetch("/cart.js", { credentials: "same-origin", cache: "no-store" });
        if (!res.ok) return null;
        const ct = (res.headers.get("content-type") || "").toLowerCase();
        if (!ct.includes("json") && !ct.includes("javascript")) return null;
        const data = await res.json();
        if (typeof data?.item_count === "number") return data.item_count;
        if (Array.isArray(data?.items)) {
          return data.items.reduce((sum, it) => sum + Number(it?.quantity || 1), 0);
        }
        return null;
      } catch {
        return null;
      }
    });
  } catch {
    return null;
  }
}

/**
 * Click common CMP cookie-consent Accept buttons across English, German, and EU banners
 * (OneTrust, Cookiebot, Usercentrics, Didomi, CookieYes, Borlabs, Complianz, Pandectes, Shopify, generic)
 */
async function tryAcceptConsent(page) {
  const cssSelectors = [
    "#onetrust-accept-btn-handler",
    "#CybotCookiebotDialogBodyLevelButtonLevelOptinAllowAll",
    'button[data-testid="uc-accept-all-button"]',
    "#uc-btn-accept-banner",
    "#didomi-notice-agree-button",
    "button.cky-btn-accept",
    "button.cmplz-accept",
    "a[data-cookie-accept-all]",
    'a[data-testid="accept-all"]',
    'button[data-tid="banner-accept"]',
    ".cc-btn.cc-allow",
    "#shopify-pc__banner__btn-accept",
  ];
  const textLabels = [
    "Accept All",
    "Accept all",
    "Allow all",
    "Accept Cookies",
    "Alle akzeptieren",
    "Alle Cookies akzeptieren",
    "Alle zulassen",
    "Akzeptieren",
    "Zustimmen",
    "Einverstanden",
    "Tout accepter",
    "Alles accepteren",
    "Aceptar todo",
    "Accetta tutto",
  ];

  // Single ~2ms DOM scan replaces 26 sequential Playwright IPC timeouts (~5s saved on stores with no CMP!)
  try {
    const matched = await page.evaluate(
      ({ cssList, labels }) => {
        const isVis = (el) => {
          if (!el) return false;
          const st = window.getComputedStyle(el);
          if (st.display === "none" || st.visibility === "hidden" || parseFloat(st.opacity || "1") === 0) {
            return false;
          }
          const r = el.getBoundingClientRect();
          return r.width > 8 && r.height > 8;
        };
        for (const sel of cssList) {
          const el = document.querySelector(sel);
          if (isVis(el)) return { kind: "css", value: sel };
        }
        const btns = Array.from(document.querySelectorAll("button, a[role='button']"));
        for (const label of labels) {
          const low = label.toLowerCase();
          for (const b of btns) {
            if (!isVis(b)) continue;
            const txt = (b.textContent || "").replace(/\s+/g, " ").trim().toLowerCase();
            if (txt.includes(low)) return { kind: "text", value: label };
          }
        }
        return null;
      },
      { cssList: cssSelectors, labels: textLabels }
    );
    if (!matched) return null;
    const sel =
      matched.kind === "css"
        ? matched.value
        : `button:has-text("${matched.value}"), a[role="button"]:has-text("${matched.value}")`;
    const btn = page.locator(sel).first();
    if (await btn.isVisible({ timeout: 300 }).catch(() => false)) {
      await btn.click({ timeout: 2000 });
      return matched.kind === "css" ? matched.value : `button:has-text("${matched.value}")`;
    }
  } catch {
    // ignore CMP miss
  }
  return null;
}

/**
 * Detect genuine WAF / Bot / CAPTCHA challenge walls strictly from HTTP status & DOM markers.
 */
async function detectBotChallenge(page, httpStatus = 200) {
  try {
    return await page.evaluate((status) => {
      const title = (document.title || "").trim();
      const bodyText = (document.body?.innerText || "").replace(/\s+/g, " ").trim();
      const bodyLen = bodyText.length;

      if (
        document.querySelector(
          '#challenge-running, #challenge-form, iframe[src*="challenges.cloudflare.com"], #cf-challenge-running'
        ) ||
        /^just a moment\.{0,3}$/i.test(title) ||
        /attention required!\s*\|\s*cloudflare/i.test(title)
      ) {
        return { blocked: true, reason: "Cloudflare challenge / Turnstile wall" };
      }
      if (
        document.querySelector('#px-captcha, iframe[src*="captcha-delivery.com"], [data-sitekey][class*="h-captcha"]') ||
        /pardon our interruption|verify you are human|are you a robot|human verification/i.test(title) ||
        (bodyLen < 500 && /verify you are human|enable javascript and cookies to continue|checking your browser/i.test(bodyText))
      ) {
        return { blocked: true, reason: "Anti-bot / CAPTCHA verification wall" };
      }
      if (
        (status === 403 || status === 429 || status === 503) &&
        (bodyLen < 650 || /access denied|forbidden|request blocked|too many requests/i.test(`${title} ${bodyText.slice(0, 220)}`))
      ) {
        return { blocked: true, reason: `HTTP ${status} WAF / access protection` };
      }
      return { blocked: false, reason: "" };
    }, httpStatus);
  } catch {
    return { blocked: false, reason: "" };
  }
}

/**
 * Evidence-based site classification (Ecommerce Storefront vs General/Lead-Gen Website)
 * plus discovery of 1-hop collection links (for editorial ecommerce homepages)
 * and high-intent internal pages (for general websites).
 */
async function inspectSiteContext(page) {
  try {
    return await page.evaluate(() => {
      const host = location.hostname.replace(/^www\./, "");
      const htmlHead = (document.documentElement?.innerHTML || "").slice(0, 45000);
      const bodyText = (document.body?.innerText || "").slice(0, 15000);

      let detectedPlatform = "Website";
      const isShopify = Boolean(
        window.Shopify ||
          document.querySelector('script[src*="cdn.shopify.com"], meta[name="shopify-digital-wallet"]')
      );
      const isWoo = Boolean(
        document.querySelector(
          'link[href*="woocommerce"], script[src*="woocommerce"], .woocommerce, body.woocommerce-page'
        ) || /wc-ajax/i.test(htmlHead)
      );
      const isMagento = Boolean(
        document.querySelector('script[src*="Magento_"], script[type="text/x-magento-init"]')
      );
      const isBigCommerce = Boolean(
        document.querySelector('script[src*="cdn11.bigcommerce.com"], link[href*="bigcommerce.com"]')
      );
      const isWebflowEcom = Boolean(
        document.querySelector('[data-node-type="commerce-add-to-cart-button"], [data-wf-commerce-cart]')
      );

      if (isShopify) detectedPlatform = "Shopify";
      else if (isWoo) detectedPlatform = "WooCommerce";
      else if (isMagento) detectedPlatform = "Magento";
      else if (isBigCommerce) detectedPlatform = "BigCommerce";
      else if (isWebflowEcom) detectedPlatform = "Webflow Ecommerce";

      const hasJsonLdProduct = Array.from(
        document.querySelectorAll('script[type="application/ld+json"]')
      ).some((s) => /"@type"\s*:\s*"(?:Product|OfferCatalog|Store)"/i.test(s.textContent || ""));

      const anchors = Array.from(document.querySelectorAll("a[href]"));
      const hasCartOrShopLink = anchors.some((a) => {
        try {
          const u = new URL(a.href, location.href);
          if (!u.hostname.replace(/^www\./, "").endsWith(host)) return false;
          return /\/(?:cart|bag|basket|checkout|collections?|shop|best-sellers)\b/i.test(
            u.pathname
          );
        } catch {
          return false;
        }
      });

      const hasPriceSignal =
        /(?:₹|\$|€|£|¥|Rs\.?\s*|INR\s*|USD\s*|AED\s*|CAD\s*|AUD\s*)\s*\d/i.test(bodyText);
      const hasAddControl = Boolean(
        document.querySelector(
          'form[action*="/cart/add"], .add-to-cart, [class*="add-to-cart" i], [class*="addToCart" i], button.single_add_to_cart_button'
        )
      );

      const isEcommerce = Boolean(
        isShopify ||
          isWoo ||
          isMagento ||
          isBigCommerce ||
          isWebflowEcom ||
          hasAddControl ||
          (hasCartOrShopLink && (hasPriceSignal || hasJsonLdProduct))
      );
      if (isEcommerce && detectedPlatform === "Website") {
        detectedPlatform = "Custom Ecommerce";
      }

      // 1-hop collection/shop URL candidate for editorial ecommerce homepages
      const collectionCandidates = [];
      // High-intent secondary page candidate for general / SaaS / lead-gen websites
      const secondaryCandidates = [];
      const skipRe =
        /^\/(?:$|cart|checkout|checkouts|account|login|signin|sign-in|logout|register|terms|privacy|policy|policies|cookie|legal|404|search|wp-admin|wp-login)\b/i;

      for (const a of anchors) {
        try {
          const u = new URL(a.href, location.href);
          if (!/^https?:$/i.test(u.protocol)) continue;
          if (!u.hostname.replace(/^www\./, "").endsWith(host)) continue;
          if (u.pathname === "/" || u.href.replace(/#.*$/, "") === location.href.replace(/#.*$/, "")) continue;
          if (/\.(?:pdf|png|jpe?g|webp|svg|zip|mp4|xml|json)$/i.test(u.pathname)) continue;

          if (/^\/(?:collections\/[^/?#]+|collections|shop|store|best-sellers|bestsellers|products|catalog|menu|all-products)\b/i.test(u.pathname)) {
            const txt = (a.innerText || "").trim();
            const score =
              (/collections\/[^/?#]+|best-sellers|shop/i.test(u.pathname) ? 10 : 6) +
              (/shop|best|all|collection|store/i.test(txt) ? 4 : 0);
            collectionCandidates.push({ href: u.href, score });
          }

          if (!skipRe.test(u.pathname)) {
            const p = u.pathname.toLowerCase();
            let score = 2;
            if (/^\/(?:pricing|plans)\b/.test(p)) score += 14;
            else if (/^\/(?:contact|book|demo|schedule|get-started|signup|sign-up|trial|quote)\b/.test(p)) score += 12;
            else if (/^\/(?:features|solutions|services|product|platform|work|case-studies)\b/.test(p)) score += 8;
            else if (/^\/(?:about|team|blog)\b/.test(p)) score += 5;
            if (a.closest("header, nav")) score += 4;
            if (a.closest("footer")) score -= 3;
            secondaryCandidates.push({ href: u.href, score });
          }
        } catch {}
      }

      collectionCandidates.sort((a, b) => b.score - a.score);
      secondaryCandidates.sort((a, b) => b.score - a.score);

      return {
        siteType: isEcommerce ? "ecommerce" : "website",
        detectedPlatform,
        collectionUrl: collectionCandidates[0]?.href || "",
        secondaryPageUrl: secondaryCandidates[0]?.href || "",
      };
    });
  } catch {
    return {
      siteType: "website",
      detectedPlatform: "Website",
      collectionUrl: "",
      secondaryPageUrl: "",
    };
  }
}

/**
 * Pick a REAL physical product URL (strictly skipping gift cards, warranties, samples, donations)
 */
async function findRealProductUrls(page) {
  return page.evaluate(() => {
    const host = location.hostname.replace(/^www\./, "");
    const badSlug =
      /(gift[-_]?card|e[-_]?gift|digital[-_]?gift|rise[-_]?ai|sample|warranty|shipping[-_]?protection|route[-_]?protection|donation|tip)/i;
    const nonProductPath =
      /^\/(?:$|cart|checkout|checkouts|account|login|signin|sign-in|register|signup|search|wishlist|terms|terms-conditions|privacy|privacy-policy|policy|policies|refund|shipping|return|contact|about|faq|blog|blogs|news|careers|pages|help|support|track|orders|buy-again|stores|locations|category|categories|collections?\/?$)/i;
    const priceRe =
      /(?:₹|\$|€|£|¥|Rs\.?\s*|INR\s*|USD\s*|AED\s*|CAD\s*|AUD\s*)\s*\d/i;
    const addTextRe = /\b(?:add|add to cart|add to bag|add to basket|buy now)\b/i;

    const findCardContainer = (a) => {
      let el = a;
      for (let d = 0; d < 5 && el && el.parentElement; d++) {
        el = el.parentElement;
        if (el === document.body || el.tagName === "MAIN" || el.tagName === "SECTION") break;
        const txt = (el.innerText || "").trim();
        if (txt.length > 0 && txt.length <= 500 && el.querySelector("img")) {
          if (priceRe.test(txt) || addTextRe.test(txt)) return el;
        }
      }
      return null;
    };

    const scoreLink = (a) => {
      try {
        const u = new URL(a.href, location.href);
        if (!/^https?:$/i.test(u.protocol)) return null;
        if (!u.hostname.replace(/^www\./, "").endsWith(host)) return null;
        if (nonProductPath.test(u.pathname)) return null;
        if (badSlug.test(u.pathname)) return null;

        const isPlatformProductLink =
          a.matches(
            ".woocommerce-LoopProduct-link, .product-item-link, .card-figure a, [data-product-id] a, [itemtype*='Product'] a"
          );
        const matchesSlug =
          /\/products\/[^/?#]+|\/product\/[^/?#]+|\/p\/[^/?#]+|\/item\/[^/?#]+|\/dp\/[^/?#]+|\/pd\/[^/?#]+/i.test(
            u.pathname
          );

        const inHeaderFooter = !!a.closest("header, footer, nav");
        let isCardProduct = false;
        let cardHasPrice = false;
        let cardHasAdd = false;
        if (!matchesSlug && !isPlatformProductLink && !inHeaderFooter) {
          const segments = u.pathname.split("/").filter(Boolean);
          const card = findCardContainer(a);
          if (card && segments.length >= 1) {
            const cardTxt = (card.innerText || "").trim();
            cardHasPrice = priceRe.test(cardTxt);
            cardHasAdd = addTextRe.test(cardTxt);
            // Require either a deep slug (>=2 segments) OR both price + image/add inside a real product card
            if (segments.length >= 2 || (cardHasPrice && (cardHasAdd || segments[0].includes("-")))) {
              isCardProduct = true;
            }
          }
        }

        if (!matchesSlug && !isPlatformProductLink && !isCardProduct) {
          return null;
        }

        const inMain = !!a.closest("main, [role='main'], .main-content, #MainContent");
        const segments = u.pathname.split("/").filter(Boolean);
        const score =
          (matchesSlug ? 12 : 0) +
          (isPlatformProductLink ? 8 : 0) +
          (isCardProduct ? 6 : 0) +
          (cardHasPrice ? 4 : 0) +
          (cardHasAdd ? 3 : 0) +
          (segments.length >= 2 ? 3 : 0) +
          (inMain ? 8 : 0) +
          (inHeaderFooter ? -10 : 2);
        return { href: u.href, score };
      } catch {
        return null;
      }
    };

    const scored = Array.from(document.querySelectorAll("a[href]"))
      .map(scoreLink)
      .filter(Boolean)
      .sort((a, b) => b.score - a.score);

    const unique = [];
    const seenPath = new Set();
    for (const item of scored) {
      try {
        const p = new URL(item.href).pathname.replace(/\/+$/, "").toLowerCase();
        if (seenPath.has(p)) continue;
        seenPath.add(p);
        unique.push(item.href);
        if (unique.length >= 4) break;
      } catch {}
    }
    if (unique.length > 0) return unique;

    // Fallback: inspect JSON-LD for an explicit schema.org Product URL
    for (const s of document.querySelectorAll('script[type="application/ld+json"]')) {
      try {
        const parsed = JSON.parse(s.textContent || "");
        const nodes = Array.isArray(parsed)
          ? parsed
          : Array.isArray(parsed?.["@graph"])
          ? parsed["@graph"]
          : [parsed];
        for (const n of nodes) {
          if (n && String(n["@type"] || "").toLowerCase() === "product" && typeof n.url === "string") {
            const u = new URL(n.url, location.href);
            if (u.hostname.replace(/^www\./, "").endsWith(host) && !badSlug.test(u.pathname)) {
              return [u.href];
            }
          }
        }
      } catch {}
    }

    return [];
  });
}

async function findRealProductUrl(page) {
  const list = await findRealProductUrls(page);
  return list[0] || "";
}

async function readDataLayerEvents(page, prevLen = 0) {
  try {
    return await page.evaluate((startIdx) => {
      if (!Array.isArray(window.dataLayer)) return { len: 0, events: [] };
      const slice = window.dataLayer.slice(startIdx);
      const events = [];
      for (const item of slice) {
        if (!item) continue;
        if (typeof item === "object" && item.event) {
          events.push(String(item.event));
        } else if (
          typeof item === "object" &&
          item[0] === "event" &&
          typeof item[1] === "string"
        ) {
          events.push(item[1]);
        }
      }
      return { len: window.dataLayer.length, events };
    }, prevLen);
  } catch {
    return { len: prevLen, events: [] };
  }
}

/**
 * Attempt verified Add-to-Cart click and confirm real cart mutation
 */
async function tryAddToCart(page, onCartApiHitRef) {
  // Close common popup modals blocking clicks (Escape key)
  try {
    await page.keyboard.press("Escape");
    await page.waitForTimeout(300);
  } catch {
    // ignore
  }

  // If a size/variant radio or select is unselected, try selecting first enabled option gracefully
  try {
    const firstSelect = page.locator("form select:not([disabled]), main select:not([disabled])").first();
    if (await firstSelect.isVisible({ timeout: 350 }).catch(() => false)) {
      await firstSelect.evaluate((sel) => {
        const cur = sel.options[sel.selectedIndex];
        if (!cur || cur.disabled || !cur.value || /select|choose|wählen|auswählen/i.test(cur.textContent || "")) {
          const valid = Array.from(sel.options).find(
            (o) => !o.disabled && o.value && !/select|choose|sold out|out of stock|ausverkauft|wählen/i.test(o.textContent || "")
          );
          if (valid) {
            sel.value = valid.value;
            sel.dispatchEvent(new Event("change", { bubbles: true }));
          }
        }
      }).catch(() => {});
    }
    // Also check if ATC button is currently disabled due to unselected size/variant swatch radio
    const disabledAtc = page.locator('form[action*="/cart/add"] button[type="submit"][disabled], button[name="add"][disabled]').first();
    if (await disabledAtc.isVisible({ timeout: 250 }).catch(() => false)) {
      const swatch = page.locator(
        'fieldset label:not(.disabled):not(.soldout), .swatch-element:not(.soldout) label, [data-option-value]:not([disabled]):not(.disabled)'
      ).first();
      if (await swatch.isVisible({ timeout: 350 }).catch(() => false)) {
        await swatch.click({ timeout: 1500 }).catch(() => {});
        await page.waitForTimeout(400);
      }
    }
  } catch {
    // ignore
  }

  const atcSelectors = [
    // Shopify / Shopify Plus
    'form[action*="/cart/add"] button[type="submit"]:not([disabled])',
    'button[name="add"]:not([disabled])',
    // WooCommerce
    'button.single_add_to_cart_button:not([disabled])',
    // Magento 2
    '#product-addtocart-button:not([disabled])',
    'button.action.tocart:not([disabled])',
    // BigCommerce
    '#form-action-addToCart:not([disabled])',
    'input#form-action-addToCart:not([disabled])',
    // Webflow Ecommerce
    '[data-node-type="commerce-add-to-cart-button"]:not([disabled])',
    // Headless / Custom React / Next.js / D2C SPAs
    'button[data-testid*="add-to-cart" i]:not([disabled])',
    '[data-action*="add-to-cart" i]:not([disabled])',
    'button:has-text("Add to Cart"):not([disabled])',
    'button:has-text("Add to Bag"):not([disabled])',
    'button:has-text("Add to Basket"):not([disabled])',
    'button:has-text("ADD TO CART"):not([disabled])',
    'button:has-text("ADD TO BAG"):not([disabled])',
    'button:has-text("ADD TO BASKET"):not([disabled])',
    // German & EU storefront ATC buttons
    'button:has-text("In den Warenkorb"):not([disabled])',
    'button:has-text("In die Einkaufstasche"):not([disabled])',
    'button:has-text("Zum Warenkorb"):not([disabled])',
    'button:has-text("Ajouter au panier"):not([disabled])',
    'button:has-text("Toevoegen aan winkelwagen"):not([disabled])',
    'button:has-text("Añadir al carrito"):not([disabled])',
    'button:has-text("Aggiungi al carrello"):not([disabled])',
    '.add-to-cart:not([disabled])',
    '[class*="add-to-cart" i]:not([disabled])',
    '[class*="addToCart" i]:not([disabled])',
  ];

  // Snapshot authoritative Shopify /cart.js item_count BEFORE clicking Add to Cart
  const beforeCartCount = await readShopifyCartItemCount(page);

  // Fast single-pass DOM pre-scan (~2ms) to locate the exact visible enabled ATC control
  // instead of 26 sequential Playwright visibility timeouts!
  const matchedAtcInfo = await page
    .evaluate(() => {
      const isVis = (el) => {
        if (!el || el.disabled) return false;
        const st = window.getComputedStyle(el);
        if (st.display === "none" || st.visibility === "hidden" || parseFloat(st.opacity || "1") === 0) {
          return false;
        }
        const r = el.getBoundingClientRect();
        return r.width > 12 && r.height > 12;
      };
      const badRe = /sold out|out of stock|notify me|unavailable|select|ausverkauft|nicht verfügbar/i;
      const cssList = [
        'form[action*="/cart/add"] button[type="submit"]:not([disabled])',
        'button[name="add"]:not([disabled])',
        'button.single_add_to_cart_button:not([disabled])',
        '#product-addtocart-button:not([disabled])',
        'button.action.tocart:not([disabled])',
        '#form-action-addToCart:not([disabled])',
        'input#form-action-addToCart:not([disabled])',
        '[data-node-type="commerce-add-to-cart-button"]:not([disabled])',
        'button[data-testid*="add-to-cart" i]:not([disabled])',
        '[data-action*="add-to-cart" i]:not([disabled])',
        '.add-to-cart:not([disabled])',
        '[class*="add-to-cart" i]:not([disabled])',
        '[class*="addToCart" i]:not([disabled])',
      ];
      for (const sel of cssList) {
        try {
          const el = document.querySelector(sel);
          if (isVis(el) && !badRe.test((el.textContent || el.value || "").trim())) {
            return { kind: "css", value: sel };
          }
        } catch {}
      }
      const textLabels = [
        "add to cart",
        "add to bag",
        "add to basket",
        "in den warenkorb",
        "in die einkaufstasche",
        "zum warenkorb",
        "ajouter au panier",
        "toevoegen aan winkelwagen",
        "añadir al carrito",
        "aggiungi al carrello",
      ];
      const buttons = Array.from(document.querySelectorAll("button, [role='button'], input[type='submit']"));
      for (const label of textLabels) {
        for (const el of buttons) {
          if (!isVis(el)) continue;
          const txt = (el.textContent || el.value || "").replace(/\s+/g, " ").trim();
          if (badRe.test(txt)) continue;
          if (txt.toLowerCase().includes(label)) {
            return { kind: "text", value: txt.slice(0, 60) };
          }
        }
      }
      for (const exactLabel of ["ADD", "Add", "+ ADD", "+ Add"]) {
        for (const el of Array.from(document.querySelectorAll("button, [role='button'], div"))) {
          if (!isVis(el)) continue;
          const txt = (el.textContent || "").trim();
          const r = el.getBoundingClientRect();
          if (txt === exactLabel && r.width >= 36 && r.height >= 20) {
            return { kind: "exact", value: exactLabel };
          }
        }
      }
      return null;
    })
    .catch(() => null);

  let clickedSelector = null;
  let clickStartedAt = 0;
  if (matchedAtcInfo) {
    try {
      const sel =
        matchedAtcInfo.kind === "css"
          ? matchedAtcInfo.value
          : matchedAtcInfo.kind === "exact"
            ? `button:text-is("${matchedAtcInfo.value}"), [role="button"]:text-is("${matchedAtcInfo.value}"), div:text-is("${matchedAtcInfo.value}")`
            : `button:has-text("${matchedAtcInfo.value.replace(/"/g, '\\"')}"), [role="button"]:has-text("${matchedAtcInfo.value.replace(/"/g, '\\"')}")`;
      const btn = page.locator(sel).first();
      if (await btn.isVisible({ timeout: 350 }).catch(() => false)) {
        await btn.scrollIntoViewIfNeeded().catch(() => {});
        clickStartedAt = Date.now();
        await btn.click({ timeout: 4000 });
        clickedSelector = sel;
      }
    } catch {}
  }

  // Fallback selector loop only if fast DOM pre-scan missed shadow/custom controls
  if (!clickedSelector) {
    for (const sel of atcSelectors) {
      try {
        const btn = page.locator(sel).first();
        if (await btn.isVisible({ timeout: 120 })) {
          const text = ((await btn.textContent()) || "").trim();
          if (/sold out|out of stock|notify me|unavailable|select|ausverkauft|nicht verfügbar/i.test(text)) {
            continue;
          }
          await btn.scrollIntoViewIfNeeded().catch(() => {});
          clickStartedAt = Date.now();
          await btn.click({ timeout: 4000 });
          clickedSelector = sel;
          break;
        }
      } catch {
        // try next selector
      }
    }
  }

  if (!clickedSelector) {
    return { attempted: false, confirmed: false, clickStartedAt: 0, method: "No Add-to-Cart button found" };
  }

  // Event-driven wakeup: wake immediately once cart API response confirms/rejects OR URL redirects to /cart
  const waitStart = Date.now();
  while (Date.now() - waitStart < 3200) {
    if (Array.isArray(onCartApiHitRef.pendingChecks) && onCartApiHitRef.pendingChecks.length > 0) {
      await Promise.allSettled(onCartApiHitRef.pendingChecks.splice(0));
    }
    if (onCartApiHitRef.hit || onCartApiHitRef.rejectedReason || onCartApiHitRef.ambiguous) break;
    if (/\/cart(\b|\/|\?)|\/warenkorb(\b|\/|\?)/i.test(page.url())) break;
    await page.waitForTimeout(90);
  }
  if (Array.isArray(onCartApiHitRef.pendingChecks) && onCartApiHitRef.pendingChecks.length > 0) {
    await Promise.allSettled(onCartApiHitRef.pendingChecks.splice(0));
  }

  // Authoritative before/after Shopify /cart.js delta check whenever response didn't already confirm or reject
  // (Crucial for HTTP 204 empty-body responses: proves an item was ACTUALLY added rather than empty cart!)
  let cartDeltaConfirmed = false;
  let cartVerifiedEmpty = false;
  let afterCartCount = null;
  if (!onCartApiHitRef.hit && !onCartApiHitRef.rejectedReason && beforeCartCount !== null) {
    afterCartCount = await readShopifyCartItemCount(page);
    if (afterCartCount !== null) {
      if (afterCartCount > beforeCartCount) {
        cartDeltaConfirmed = true;
      } else {
        cartVerifiedEmpty = afterCartCount === 0 || afterCartCount <= beforeCartCount;
      }
    }
  }

  // Confirm cart mutation via validated network response OR cart.js item_count delta OR non-empty cart redirect/drawer
  // NEVER confirm an empty cart (e.g. HTTP 204 with afterCartCount === 0 or GraphQL totalQuantity === 0)!
  const urlNow = page.url();
  const redirectedToCart = /\/cart(\b|\/|\?)|\/warenkorb(\b|\/|\?)/i.test(urlNow);
  let drawerOpened = false;
  if (
    !onCartApiHitRef.hit &&
    !cartDeltaConfirmed &&
    !cartVerifiedEmpty &&
    !redirectedToCart &&
    !onCartApiHitRef.rejectedReason
  ) {
    try {
      const drawerCheck = await page.evaluate(() => {
        const drawer = document.querySelector(
          'cart-drawer, [id*="CartDrawer" i], [class*="cart-drawer" i]'
        );
        if (!drawer) return { open: false, empty: false };
        const st = window.getComputedStyle(drawer);
        const r = drawer.getBoundingClientRect();
        const visible = st.display !== "none" && st.visibility !== "hidden" && r.width > 120 && r.height > 120;
        if (!visible) return { open: false, empty: false };
        const txt = (drawer.innerText || "").replace(/\s+/g, " ");
        const looksEmpty = /\b(your cart is empty|cart is empty|0 items|bag is empty|warenkorb ist leer)\b/i.test(txt);
        const hasCo = Boolean(drawer.querySelector('button[name="checkout"], a[href*="/checkout"]'));
        return { open: hasCo && !looksEmpty, empty: looksEmpty };
      });
      drawerOpened = Boolean(drawerCheck?.open);
      if (drawerCheck?.empty) cartVerifiedEmpty = true;
    } catch {}
  }

  const confirmed = Boolean(
    onCartApiHitRef.hit ||
      cartDeltaConfirmed ||
      (!onCartApiHitRef.rejectedReason &&
        !cartVerifiedEmpty &&
        !onCartApiHitRef.ambiguous &&
        (redirectedToCart || drawerOpened))
  );

  const rejectedOrEmptyReason =
    onCartApiHitRef.rejectedReason ||
    (cartVerifiedEmpty
      ? onCartApiHitRef.ambiguous
        ? `Cart remained empty after ${onCartApiHitRef.ambiguousReason || "ambiguous response"} (${beforeCartCount}->${afterCartCount})`
        : `Cart item count unchanged (${beforeCartCount}->${afterCartCount})`
      : onCartApiHitRef.ambiguous
        ? `Ambiguous cart response (${onCartApiHitRef.ambiguousReason || "empty_body"}) without verified cart line`
        : "");

  return {
    attempted: true,
    confirmed,
    clickStartedAt,
    rejectedReason: rejectedOrEmptyReason,
    method: onCartApiHitRef.hit
      ? `network:${onCartApiHitRef.url}`
      : cartDeltaConfirmed
      ? `cart_delta:${beforeCartCount}->${afterCartCount}`
      : confirmed && redirectedToCart
      ? "redirect:/cart"
      : confirmed && drawerOpened
      ? "drawer:cart-opened"
      : rejectedOrEmptyReason
      ? `rejected:${rejectedOrEmptyReason}`
      : "unconfirmed",
  };
}

/**
 * Safely initiate checkout after verified cart mutation and stop cleanly
 * before shipping/payment inputs — never submits orders or touches shopper PII.
 */
async function tryCheckoutInitiation(page) {
  const checkoutSelectors = [
    'button[name="checkout"]:not([disabled])',
    'a[href*="/checkout"]',
    'button:has-text("Proceed to Checkout"):not([disabled])',
    'button:has-text("Go to Checkout"):not([disabled])',
    'button:has-text("Check out"):not([disabled])',
    'button:has-text("Checkout"):not([disabled])',
    'a:has-text("Proceed to Checkout")',
    'a:has-text("Checkout")',
    // German & EU checkout buttons
    'button:has-text("Zur Kasse"):not([disabled])',
    'button:has-text("Weiter zur Kasse"):not([disabled])',
    'button:has-text("Jetzt bezahlen"):not([disabled])',
    'a:has-text("Zur Kasse")',
    'button:has-text("Commander"):not([disabled])',
    'button:has-text("Afrekenen"):not([disabled])',
    'button:has-text("Finalizar compra"):not([disabled])',
    '.cart__checkout-button:not([disabled])',
    '.checkout-button:not([disabled])',
  ];

  const CHECKOUT_PATH_RE = /\/checkouts?(\b|\/|\?)|\/order-summary(\b|\/|\?)|\/kasse(\b|\/|\?)/i;
  let trackingCheckoutNav = false;
  let checkoutNavTerminalStatus = null;
  let checkoutNavAnyStatus = null;
  const subframeStatusByUrl = new Map();

  const normalizeFrameUrl = (raw, base = "") => {
    try {
      const u = base ? new URL(String(raw || ""), base) : new URL(String(raw || ""));
      u.hash = "";
      return u.href;
    } catch {
      return String(raw || "").split("#")[0];
    }
  };

  const recordSubframeStatus = (req, status) => {
    const seen = new Set();
    let cur = req;
    while (cur && !seen.has(cur)) {
      seen.add(cur);
      const norm = normalizeFrameUrl(cur.url());
      if (norm && !/^about:blank/i.test(norm)) {
        subframeStatusByUrl.set(norm, status);
      }
      cur = cur.redirectedFrom ? cur.redirectedFrom() : null;
    }
  };

  const onCheckoutNavResponse = (res) => {
    try {
      const req = res.request();
      const frame = req.frame();
      const st = res.status();
      // Track EVERY subframe document response (e.g. payment iframes returning HTTP 503 / 500 / 404 or 200)
      if (frame && frame !== page.mainFrame() && (req.resourceType() === "document" || req.isNavigationRequest())) {
        if (st < 300 || st >= 400) {
          recordSubframeStatus(req, st);
        }
        return;
      }
      if (!trackingCheckoutNav) return;
      if (!req.isNavigationRequest() || frame !== page.mainFrame()) return;
      const u = res.url();
      checkoutNavAnyStatus = st;
      // Record terminal non-3xx document status (specifically catching HTTP 404/500/403 on /checkout!)
      if (st < 300 || st >= 400) {
        if (CHECKOUT_PATH_RE.test(u) || checkoutNavTerminalStatus === null) {
          checkoutNavTerminalStatus = st;
        }
      }
    } catch {}
  };

  const onSubframeRequestFailed = (req) => {
    try {
      const frame = req.frame();
      if (frame && frame !== page.mainFrame() && (req.resourceType() === "document" || req.isNavigationRequest())) {
        recordSubframeStatus(req, 0);
      }
    } catch {}
  };

  page.on("response", onCheckoutNavResponse);
  page.on("requestfailed", onSubframeRequestFailed);

  // Fast 2ms DOM scan helper to find the first visible non-express checkout control
  const findVisibleCheckoutControl = async () => {
    try {
      return await page.evaluate(() => {
        const isVis = (el) => {
          if (!el || el.disabled) return false;
          const st = window.getComputedStyle(el);
          if (st.display === "none" || st.visibility === "hidden" || parseFloat(st.opacity || "1") === 0) {
            return false;
          }
          const r = el.getBoundingClientRect();
          return r.width > 12 && r.height > 12;
        };
        const expressRe = /paypal|apple\s*pay|shop\s*pay|google\s*pay|klarna|afterpay/i;
        const cssList = [
          'button[name="checkout"]:not([disabled])',
          'a[href*="/checkout"]',
          '.cart__checkout-button:not([disabled])',
          '.checkout-button:not([disabled])',
        ];
        for (const sel of cssList) {
          for (const el of Array.from(document.querySelectorAll(sel))) {
            if (!isVis(el)) continue;
            if (expressRe.test((el.textContent || "").trim())) continue;
            return { kind: "css", value: sel };
          }
        }
        const labels = [
          "proceed to checkout",
          "go to checkout",
          "check out",
          "checkout",
          "zur kasse",
          "weiter zur kasse",
          "jetzt bezahlen",
          "commander",
          "afrekenen",
          "finalizar compra",
        ];
        const controls = Array.from(document.querySelectorAll("button:not([disabled]), a"));
        for (const label of labels) {
          for (const el of controls) {
            if (!isVis(el)) continue;
            const txt = (el.textContent || "").replace(/\s+/g, " ").trim();
            if (expressRe.test(txt)) continue;
            if (txt.toLowerCase().includes(label)) {
              return { kind: "text", value: txt.slice(0, 60) };
            }
          }
        }
        return null;
      });
    } catch {
      return null;
    }
  };

  const clickMatchedCheckout = async (matched) => {
    if (!matched) return false;
    try {
      const sel =
        matched.kind === "css"
          ? matched.value
          : `button:has-text("${matched.value.replace(/"/g, '\\"')}"), a:has-text("${matched.value.replace(/"/g, '\\"')}")`;
      const el = page.locator(sel).first();
      if (!(await el.isVisible({ timeout: 350 }).catch(() => false))) return false;
      await el.scrollIntoViewIfNeeded().catch(() => {});
      trackingCheckoutNav = true;
      checkoutNavTerminalStatus = null;
      checkoutNavAnyStatus = null;
      subframeStatusByUrl.clear();
      await el.click({ timeout: 4000 }).catch(() => {});
      return true;
    } catch {
      trackingCheckoutNav = false;
      return false;
    }
  };

  try {
    let clicked = await clickMatchedCheckout(await findVisibleCheckoutControl());

    // Fallback: if ATC left a drawer closed and didn't navigate, try visible cart trigger first, then /cart
    if (!clicked && !/\/cart(\b|\/|\?)/i.test(page.url())) {
      const cartTriggers = [
        'a[href*="/cart"]',
        'button[aria-label*="cart" i]',
        '[class*="cart-icon" i]',
        'a:has-text("My Cart")',
        'button:has-text("View Cart")',
      ];
      for (const csel of cartTriggers) {
        try {
          const cEl = page.locator(csel).first();
          if (await cEl.isVisible({ timeout: 150 })) {
            await cEl.click({ timeout: 2500 }).catch(() => {});
            const dStart = Date.now();
            while (Date.now() - dStart < 900) {
              const found = await findVisibleCheckoutControl();
              if (found) {
                clicked = await clickMatchedCheckout(found);
                break;
              }
              await page.waitForTimeout(120);
            }
            break;
          }
        } catch {}
      }
    }

    if (!clicked && !/\/cart(\b|\/|\?)/i.test(page.url())) {
      try {
        const origin = new URL(page.url()).origin;
        trackingCheckoutNav = false;
        await page.goto(`${origin}/cart`, { waitUntil: "domcontentloaded", timeout: 15000 });
        const cStart = Date.now();
        while (Date.now() - cStart < 1000) {
          const found = await findVisibleCheckoutControl();
          if (found) {
            clicked = await clickMatchedCheckout(found);
            break;
          }
          await page.waitForTimeout(120);
        }
      } catch {
        trackingCheckoutNav = false;
      }
    }

    const detectOtpOrLoginGate = async () => {
      try {
        const cur = page.url();
        if (/\/(?:login|signin|sign-in|account\/login|auth)\b/i.test(cur)) {
          return "otp_login_required";
        }
        const hasGate = await page.evaluate(() => {
          // 1. Visible login/OTP modal overlays
          const modals = Array.from(
            document.querySelectorAll('[role="dialog"], .modal, [class*="modal" i], [class*="login" i], [class*="otp" i]')
          ).filter((el) => {
            const st = window.getComputedStyle(el);
            const rect = el.getBoundingClientRect();
            return st.display !== "none" && st.visibility !== "hidden" && rect.width > 120 && rect.height > 80;
          });
          for (const m of modals) {
            const txt = (m.innerText || "").replace(/\s+/g, " ");
            if (/login first|get otp|send otp|enter (?:your )?(?:mobile|phone|otp)|sign in to (?:continue|checkout)|log in to (?:continue|checkout)/i.test(txt)) {
              return true;
            }
          }
          // 2. Full-page HTTP 200 login / OTP wall rendered directly on /checkout (never let a bare container or postal estimator hide a login wall!)
          const hasCheckoutFields = Array.from(
            document.querySelectorAll(
              'input[autocomplete*="street-address" i], input[autocomplete*="address-line" i], input[name*="checkout[shipping" i], input[name*="address1" i], input[autocomplete*="cc-" i]'
            )
          ).some((el) => {
            const st = window.getComputedStyle(el);
            const r = el.getBoundingClientRect();
            return (
              st.display !== "none" &&
              st.visibility !== "hidden" &&
              r.width > 4 &&
              r.height > 4 &&
              !el.disabled &&
              el.getAttribute("aria-disabled") !== "true"
            );
          });
          if (!hasCheckoutFields) {
            const hasPasswordOrOtp = Boolean(
              document.querySelector(
                'input[type="password"], input[autocomplete="one-time-code"], input[name*="otp" i], input[id*="otp" i]'
              )
            );
            const bodyTxt = (document.body?.innerText || "").replace(/\s+/g, " ");
            const hasLoginWallText =
              /\b(?:sign in to (?:continue|checkout)|log in to (?:continue|checkout)|login required|please log in|please sign in|customer login|login first|get otp|send otp|enter (?:your )?(?:mobile|phone|otp)|verify otp)\b/i.test(
                bodyTxt
              );
            if (hasPasswordOrOtp || hasLoginWallText) {
              return true;
            }
          }
          return false;
        });
        return hasGate ? "otp_login_required" : "";
      } catch {
        return "";
      }
    };

    if (!clicked) {
      const gate = await detectOtpOrLoginGate();
      return {
        attempted: Boolean(gate),
        confirmed: false,
        state: gate ? "blocked" : "not_attempted",
        httpStatus: null,
        gate,
        method: gate ? "Blocked by OTP / Login gate" : "Not triggered",
        url: "",
      };
    }

    // Event-driven checkout navigation check: wake once checkout URL loads or checkout component renders (max 3.2s)
    const preCheckoutUrl = page.url();
    const coWaitStart = Date.now();
    let reachedCheckoutUrl = false;
    let reachedCheckoutComponent = false;
    while (Date.now() - coWaitStart < 3200) {
      const cur = page.url();
      if (CHECKOUT_PATH_RE.test(cur)) {
        reachedCheckoutUrl = true;
        break;
      }
      if (cur !== preCheckoutUrl && /\/(?:login|signin|sign-in|account\/login|auth)\b/i.test(cur)) {
        break;
      }
      await page.waitForTimeout(100);
    }

    if (reachedCheckoutUrl) {
      await page.waitForLoadState("domcontentloaded", { timeout: 3000 }).catch(() => {});
      if (
        checkoutNavTerminalStatus === null &&
        checkoutNavAnyStatus !== null &&
        checkoutNavAnyStatus >= 300 &&
        checkoutNavAnyStatus < 400
      ) {
        await page.waitForTimeout(250);
      }
      // STRICT CHECKOUT LOAD VERIFICATION: HTTP 4xx/5xx (e.g. /checkout -> 404) MUST NEVER confirm checkout!
      if (checkoutNavTerminalStatus !== null && checkoutNavTerminalStatus >= 400) {
        return {
          attempted: true,
          confirmed: false,
          state: "failed",
          httpStatus: checkoutNavTerminalStatus,
          gate: "",
          url: "",
          method: `Checkout route returned HTTP ${checkoutNavTerminalStatus}`,
        };
      }
      const collectSubframeState = async () => {
        const confirmedFrameUrls = [];
        const failedFrameStatuses = {};
        for (const [normUrl, status] of subframeStatusByUrl.entries()) {
          if (status >= 200 && status < 300) {
            confirmedFrameUrls.push(normUrl);
          } else {
            failedFrameStatuses[normUrl] = status;
          }
        }
        // Inspect live child frames too: catch HTTP 200 error pages inside same-origin payment frames
        // (e.g. a 200 frame displaying "503 Service Unavailable" / "Payment unavailable" with no inputs)
        try {
          const mainFrame = page.mainFrame();
          for (const frame of page.frames()) {
            if (frame === mainFrame) continue;
            const normUrl = normalizeFrameUrl(frame.url());
            if (!normUrl || /^about:blank/i.test(normUrl)) continue;
            if (failedFrameStatuses[normUrl] !== undefined) continue;
            try {
              const frameHealth = await frame.evaluate(() => {
                const txt = (document.body?.innerText || "").replace(/\s+/g, " ").trim();
                const hasInputs = Boolean(
                  document.querySelector("input:not([type='hidden']), button, select, textarea, [contenteditable='true']")
                );
                const hasErrorText =
                  /\b(?:503\s+service\s+unavailable|service\s+unavailable|bad\s+gateway|internal\s+server\s+error|payment(?:\s+(?:gateway|frame|form|service))?\s+(?:is\s+)?(?:temporarily\s+|currently\s+)?unavailable|unable\s+to\s+load\s+payment|error\s+loading\s+payment)\b/i.test(
                    txt
                  );
                return { hasInputs, hasErrorText };
              });
              if (frameHealth.hasErrorText && !frameHealth.hasInputs) {
                failedFrameStatuses[normUrl] = subframeStatusByUrl.get(normUrl) || 503;
                const idx = confirmedFrameUrls.indexOf(normUrl);
                if (idx >= 0) confirmedFrameUrls.splice(idx, 1);
              }
            } catch {
              // Cross-origin frame — rely strictly on Playwright network status recorded in subframeStatusByUrl!
            }
          }
        } catch {}
        return { confirmedFrameUrls, failedFrameStatuses };
      };

      // STRICT SCOPED & INTERACTIVE DOM VERIFICATION:
      // 1. Scope error & loading checks to the checkout root (ignoring unrelated sidebar/upsell/recommendations/gift-wrap/optional-pickup widgets!)
      // 2. Detect blocking modal dialogs FIRST (NEVER let a postal/zip/email input inside a blocking dialog verify checkout!)
      // 3. Require a genuine checkout step inside a real checkout form (NEVER pass a lone postal-code shipping estimator!)
      // 4. Validate every payment iframe's HTTP status via Playwright network capture (HTTP 503 / 5xx / 4xx / network failure ALWAYS fails checkout!)
      // 5. Verify shopper interactivity via `elementFromPoint` hit-testing & wait up to 3.6s for SPA hydration
      // 6. Emit distinct states: `verified`, `blocked` (login/OTP or blocking dialog), `timed_out` (still loading), `failed` (outage/broken frame/no controls)
      const inspectCheckoutDom = async () => {
        const frameState = await collectSubframeState();
        return page
          .evaluate(({ confirmedFrameUrls, failedFrameStatuses }) => {
            const AUXILIARY_REGION_SELECTOR = [
              "aside",
              "footer",
              "nav",
              '[class*="recommend" i]',
              '[id*="recommend" i]',
              '[data-testid*="recommend" i]',
              '[aria-label*="recommend" i]',
              '[class*="upsell" i]',
              '[id*="upsell" i]',
              '[data-testid*="upsell" i]',
              '[class*="cross-sell" i]',
              '[class*="cross_sell" i]',
              '[class*="related-product" i]',
              '[class*="gift-wrap" i]',
              '[class*="gift_wrap" i]',
              '[id*="gift-wrap" i]',
              '[data-testid*="gift-wrap" i]',
            ].join(", ");

            const ESTIMATOR_WIDGET_SELECTOR = [
              '[class*="estimator" i]',
              '[id*="estimator" i]',
              '[data-testid*="estimator" i]',
              '[class*="shipping-calc" i]',
              '[id*="shipping-calc" i]',
              '[class*="rate-calc" i]',
              '[class*="delivery-calc" i]',
              '[class*="zip-check" i]',
              '[class*="postal-check" i]',
            ].join(", ");

            const ESTIMATOR_TEXT_RE =
              /\b(?:estimate\s+shipping|shipping\s+estimator|shipping\s+calculator|calculate\s+shipping|calculate\s+rates?|estimate\s+delivery|estimate\s+tax|check\s+delivery|check\s+availability|zip\s*code\s*(?:check|estimator)|postal\s*code\s*(?:check|estimator)|delivery\s+estimator)\b/i;

            const CHECKOUT_ACTION_BTN_RE =
              /\b(?:pay now|complete order|place order|continue to shipping|continue to payment|continue to delivery|review order|shop pay|apple pay|google pay|paypal|express checkout|weiter zum versand|weiter zur zahlung|jetzt bezahlen|kostenpflichtig bestellen|bestellung abschlie(?:ß|ss)en)\b/i;

            const OPTIONAL_ADDON_NOTICE_RE =
              /\b(?:gift[\s-]?wrap(?:ping)?|gift[\s-]?message|gift[\s-]?note|gift[\s-]?box|promo(?:\s+code)?|discount(?:\s+code)?|coupon|voucher|(?:in[\s-]?store|store|local|curbside|same[\s-]?day|branch|warehouse|order)?\s*pick[\s-]?up|click\s*(?:&|and)\s*collect|local[\s-]?delivery|same[\s-]?day[\s-]?delivery|next[\s-]?day[\s-]?delivery|overnight[\s-]?(?:shipping|delivery)|express[\s-]?(?:shipping|delivery)|priority[\s-]?(?:shipping|delivery)|international[\s-]?shipping|filialabholung|abholung(?:\s+im\s+geschäft)?|retrait\s+en\s+magasin|recogida\s+en\s+tienda|installments?|buy\s+now\s+pay\s+later|klarna|afterpay|affirm|apple\s+pay|google\s+pay|recommendations?|recommended\s+for\s+you|you\s+may\s+also\s+like|upsell|cross[\s-]?sell|related\s+items?|reviews?)\b/i;

            const CHECKOUT_WIDE_OUTAGE_RE =
              /(?:checkout(?:\s+is)?\s+(?:temporarily|currently)?\s*unavailable|cannot\s+proceed\s+to\s+checkout|unable\s+to\s+(?:load|process|open)\s+checkout|error\s+loading\s+checkout|checkout\s+error|store(?:\s+is)?\s+(?:currently\s+)?unavailable|service\s+unavailable|under\s+maintenance|scheduled\s+maintenance|your\s+cart\s+is\s+empty|cart\s+is\s+empty|no\s+items\s+in\s+(?:your\s+)?cart|page\s+not\s+found|404\s+not\s+found|kasse(?:\s+ist)?\s+(?:vorübergehend|derzeit|aktuell|momentan)?\s*nicht\s+verfügbar|checkout(?:\s+ist)?\s+(?:vorübergehend|derzeit|aktuell|momentan)?\s*nicht\s+verfügbar|bezahlvorgang(?:\s+ist)?\s+(?:vorübergehend|derzeit|aktuell|momentan)?\s*nicht\s+verfügbar|kasse\s+kann\s+(?:derzeit\s+)?nicht\s+geladen\s+werden|wartungsarbeiten|warenkorb\s+ist\s+leer|störung\s+im\s+checkout|paiement(?:\s+est)?\s+(?:temporairement\s+)?indisponible|pago\s+(?:temporalmente\s+)?no\s+disponible)/i;

            const GENERIC_OUTAGE_RE =
              /(?:temporarily\s+unavailable|currently\s+unavailable|something\s+went\s+wrong|unexpected\s+error|vorübergehend\s+nicht\s+verfügbar|derzeit\s+nicht\s+verfügbar|aktuell\s+nicht\s+verfügbar|etwas\s+ist\s+schiefgelaufen|ein\s+fehler\s+ist\s+aufgetreten|fehler\s+beim\s+laden|temporairement\s+indisponible|temporalmente\s+no\s+disponible)/i;

            const CHECKOUT_LOADING_TEXT_RE =
              /(?:loading\s+checkout|preparing\s+(?:your\s+)?checkout|initializing\s+checkout|redirecting\s+to\s+checkout|checkout\s+is\s+loading|kasse\s+wird\s+geladen|checkout\s+wird\s+geladen|bezahlvorgang\s+wird\s+geladen|bitte\s+warten)/i;

            const confirmedFrames = new Set(confirmedFrameUrls || []);
            const failedFrames = failedFrameStatuses || {};

            const resolveFrameSrc = (el) => {
              const raw = String(el.getAttribute("src") || "").trim();
              if (!raw || /^about:blank$/i.test(raw) || /^javascript:/i.test(raw)) return "";
              try {
                const u = new URL(raw, window.location.href);
                u.hash = "";
                return u.href;
              } catch {
                return raw.split("#")[0];
              }
            };

            const isVisible = (el) => {
              if (!el) return false;
              if (el.closest('[aria-hidden="true"], [inert], [hidden]')) return false;
              const st = window.getComputedStyle(el);
              if (
                st.display === "none" ||
                st.visibility === "hidden" ||
                parseFloat(st.opacity || "1") <= 0.05
              ) {
                return false;
              }
              const r = el.getBoundingClientRect();
              return r.width > 4 && r.height > 4;
            };

            const isEnabledControl = (el) => {
              if (!isVisible(el)) return false;
              if (el.disabled || el.readOnly) return false;
              if (el.getAttribute("aria-disabled") === "true") return false;
              if (el.closest('fieldset[disabled], [aria-busy="true"]')) return false;
              const st = window.getComputedStyle(el);
              if (st.pointerEvents === "none") return false;
              return true;
            };

            const isInAuxiliaryRegion = (el, root) => {
              if (!el) return false;
              const aux = el.closest(AUXILIARY_REGION_SELECTOR);
              if (!aux) return false;
              // Never treat the checkoutRoot itself (or an ancestor of checkoutRoot) as auxiliary
              if (root && (aux === root || aux.contains(root))) return false;
              return true;
            };

            const isPostalOrZipField = (el) => {
              const meta = `${el.getAttribute("name") || ""} ${el.getAttribute("id") || ""} ${el.getAttribute("autocomplete") || ""}`;
              return /(?:postal|zip|postcode|plz)/i.test(meta);
            };

            const isRealCheckoutActionButton = (el) => {
              if (!isEnabledControl(el)) return false;
              const txt = (el.innerText || el.value || el.getAttribute("aria-label") || "")
                .replace(/\s+/g, " ")
                .trim();
              return CHECKOUT_ACTION_BTN_RE.test(txt);
            };

            const isPaymentFrameElement = (el) => {
              if (!el || el.tagName !== "IFRAME" || !isVisible(el)) return false;
              const src = resolveFrameSrc(el);
              if (!src) return false;
              const r = el.getBoundingClientRect();
              return r.width >= 60 && r.height >= 24;
            };

            const PAYMENT_FRAME_SELECTOR = [
              'iframe[src*="card-fields" i]',
              'iframe[name*="card-fields" i]',
              'iframe[src*="stripe" i]',
              'iframe[src*="paypal" i]',
              'iframe[src*="shop.app" i]',
              'iframe[src*="checkout" i]',
              'iframe[src*="payment" i]',
              'iframe[name*="payment" i]',
              'iframe[title*="payment" i]',
              'iframe[title*="card" i]',
            ].join(", ");

            const STRONG_CHECKOUT_INPUT_SELECTOR = [
              'input[autocomplete*="street-address" i]',
              'input[autocomplete*="address-line" i]',
              'input[autocomplete*="cc-" i]',
              'input[name*="address1" i]',
              'input[name*="street" i]',
              'input[name*="checkout[shipping" i]',
              'input[name*="checkout[billing" i]',
              'input[name*="checkout[payment" i]',
              'input[autocomplete*="shipping" i]',
              'input[autocomplete*="billing" i]',
            ].join(", ");

            const POSTAL_INPUT_SELECTOR = [
              'input[name*="postal" i]',
              'input[name*="zip" i]',
              'input[autocomplete*="postal" i]',
              'input[id*="postal" i]',
              'input[id*="zip" i]',
            ].join(", ");

            // Determine primary checkout root container (excluding dialogs so dialogs can't masquerade as checkoutRoot)
            const checkoutRoot =
              Array.from(
                document.querySelectorAll(
                  '#checkout-main, #Form0, form[action*="checkout" i], [data-testid*="checkout-form" i], [data-testid*="checkout-main" i], main'
                )
              ).find((el) => !el.closest('[role="dialog"], [role="alertdialog"], [aria-modal="true"]')) ||
              document.body;

            // Detect blocking modal dialogs FIRST — BEFORE collecting checkout controls!
            // A blocking modal dialog containing its own postal/email/location/promo input MUST NEVER verify checkout!
            const visibleDialogs = Array.from(
              document.querySelectorAll('[role="dialog"], [role="alertdialog"], [aria-modal="true"]')
            ).filter((el) => {
              if (!isVisible(el)) return false;
              const r = el.getBoundingClientRect();
              return r.width >= 180 && r.height >= 100;
            });

            const blockingDialogs = visibleDialogs.filter((dialogEl) => {
              // If an actual checkout root / form exists OUTSIDE this dialog, the dialog is overlaying checkout -> BLOCKER!
              const hasCheckoutOutsideDialog = Array.from(
                document.querySelectorAll(
                  '#checkout-main, #Form0, form[action*="checkout" i], [data-testid*="checkout-form" i], [data-testid*="checkout-main" i]'
                )
              ).some((c) => !dialogEl.contains(c) && c !== dialogEl);
              if (hasCheckoutOutsideDialog) return true;

              // Only treat a dialog as an embedded checkout modal if it contains a genuine multi-control checkout step
              // (verified 2xx payment frame OR non-postal street/billing/cc checkout input + real checkout submit button)
              const hasVerifiedPaymentInDialog = Array.from(
                dialogEl.querySelectorAll(PAYMENT_FRAME_SELECTOR)
              ).some((f) => isPaymentFrameElement(f) && confirmedFrames.has(resolveFrameSrc(f)));
              const hasStrongAddressInDialog = Array.from(
                dialogEl.querySelectorAll(STRONG_CHECKOUT_INPUT_SELECTOR)
              ).some((inp) => isEnabledControl(inp) && !isPostalOrZipField(inp));
              const hasCheckoutActionInDialog = Array.from(
                dialogEl.querySelectorAll('button, input[type="submit"], [role="button"]')
              ).some((btn) => isRealCheckoutActionButton(btn));

              if (hasVerifiedPaymentInDialog || (hasStrongAddressInDialog && hasCheckoutActionInDialog)) {
                return false;
              }
              return true;
            });

            const isInsideBlockingDialog = (el) =>
              blockingDialogs.some((dlg) => dlg === el || dlg.contains(el));

            const isStandaloneEstimatorWidget = (el) => {
              if (!el) return false;
              const estContainer = el.closest(ESTIMATOR_WIDGET_SELECTOR);
              if (estContainer && estContainer !== checkoutRoot && !estContainer.contains(checkoutRoot)) {
                const hasRealCheckoutBtn = Array.from(
                  estContainer.querySelectorAll('button, input[type="submit"], [role="button"]')
                ).some((btn) => isRealCheckoutActionButton(btn));
                const hasValidPaymentFrame = Array.from(
                  estContainer.querySelectorAll(PAYMENT_FRAME_SELECTOR)
                ).some((f) => isPaymentFrameElement(f) && confirmedFrames.has(resolveFrameSrc(f)));
                if (!hasRealCheckoutBtn && !hasValidPaymentFrame) return true;
              }
              const form = el.closest("form");
              if (form) {
                const formTxt = (form.innerText || "").replace(/\s+/g, " ").trim();
                const formMeta = `${form.getAttribute("action") || ""} ${form.getAttribute("class") || ""} ${form.getAttribute("id") || ""}`;
                if (ESTIMATOR_TEXT_RE.test(formTxt) || /estimator|shipping[-_]?calc|rate[-_]?calc/i.test(formMeta)) {
                  const hasRealCheckoutBtn = Array.from(
                    form.querySelectorAll('button, input[type="submit"], [role="button"]')
                  ).some((btn) => isRealCheckoutActionButton(btn));
                  const hasStrongAddress = Array.from(
                    form.querySelectorAll(
                      'input[autocomplete*="street-address" i], input[autocomplete*="address-line" i], input[name*="address1" i], input[autocomplete*="cc-" i]'
                    )
                  ).some((inp) => isEnabledControl(inp));
                  if (!hasRealCheckoutBtn && !hasStrongAddress) return true;
                }
              }
              return false;
            };

            // Hit-test via document.elementFromPoint to verify the shopper can ACTUALLY click/focus the control
            // (catches blocking modals, dialogs, overlays, and backdrops covering checkout inputs!)
            const checkInteractivity = (el) => {
              if (!isEnabledControl(el)) return { enabled: false, interactive: false, coveredByModal: false };
              const r = el.getBoundingClientRect();
              if (r.bottom < 0 || r.top > window.innerHeight || r.right < 0 || r.left > window.innerWidth) {
                try {
                  el.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
                } catch {}
              }
              const r2 = el.getBoundingClientRect();
              const cx = Math.max(1, Math.min(window.innerWidth - 1, r2.left + r2.width / 2));
              const cy = Math.max(1, Math.min(window.innerHeight - 1, r2.top + r2.height / 2));
              const hit = document.elementFromPoint(cx, cy);
              if (!hit) return { enabled: true, interactive: true, coveredByModal: false };

              if (hit === el || el.contains(hit)) {
                return { enabled: true, interactive: true, coveredByModal: false };
              }
              const labelFor =
                hit.closest("label") &&
                ((el.id && hit.closest("label").getAttribute("for") === el.id) ||
                  hit.closest("label").contains(el));
              if (labelFor) {
                return { enabled: true, interactive: true, coveredByModal: false };
              }
              const modalAncestor = hit.closest(
                '[role="dialog"], [role="alertdialog"], [aria-modal="true"], .modal, .modal-backdrop, .overlay, .backdrop, [class*="modal" i], [class*="overlay" i], [class*="dialog" i], [class*="backdrop" i]'
              );
              if (modalAncestor && !modalAncestor.contains(el)) {
                return { enabled: true, interactive: false, coveredByModal: true };
              }
              const hitStyle = window.getComputedStyle(hit);
              if (
                !hit.contains(el) &&
                (hitStyle.position === "fixed" || hitStyle.position === "absolute") &&
                hit.getBoundingClientRect().width >= r2.width * 0.8 &&
                hit.getBoundingClientRect().height >= r2.height * 0.8
              ) {
                return { enabled: true, interactive: false, coveredByModal: true };
              }
              if (!hit.contains(el)) {
                return { enabled: true, interactive: false, coveredByModal: false };
              }
              return { enabled: true, interactive: true, coveredByModal: false };
            };

            const prodForms = Array.from(
              document.querySelectorAll(
                'form[action*="/cart/add"], button[name="add"], button.single_add_to_cart_button'
              )
            );
            const hasVisibleProductForm = prodForms.some((el) => {
              if (isInAuxiliaryRegion(el, checkoutRoot) || isInsideBlockingDialog(el)) return false;
              const st = window.getComputedStyle(el);
              const r = el.getBoundingClientRect();
              return st.display !== "none" && st.visibility !== "hidden" && r.width > 12 && r.height > 12;
            });

            // 1. Real interactive checkout inputs inside non-estimator, non-blocking-dialog checkout forms
            //    (bare postal/zip inputs are strictly separated and CANNOT pass alone!)
            const candidateStrongInputs = Array.from(
              document.querySelectorAll(STRONG_CHECKOUT_INPUT_SELECTOR)
            ).filter(
              (el) =>
                !isPostalOrZipField(el) &&
                !isInAuxiliaryRegion(el, checkoutRoot) &&
                !isInsideBlockingDialog(el) &&
                !isStandaloneEstimatorWidget(el)
            );

            const candidateEmailInputs = Array.from(
              document.querySelectorAll(
                'input[type="email"], input[autocomplete*="email" i], input[name*="email" i]'
              )
            ).filter(
              (el) =>
                !isInAuxiliaryRegion(el, checkoutRoot) &&
                !isInsideBlockingDialog(el) &&
                !isStandaloneEstimatorWidget(el)
            );

            const hasPasswordField = Array.from(
              document.querySelectorAll('input[type="password"]')
            ).some(
              (el) => !isInAuxiliaryRegion(el, checkoutRoot) && !isInsideBlockingDialog(el) && isVisible(el)
            );

            // 2. Payment iframes — validate ACTUAL HTTP response status (HTTP 503 / 5xx / 4xx / network failure ALWAYS fails!)
            let failedPaymentFrameStatus = null;
            let pendingPaymentFrames = 0;
            const candidatePaymentFrames = [];

            for (const el of Array.from(document.querySelectorAll(PAYMENT_FRAME_SELECTOR))) {
              if (isInAuxiliaryRegion(el, checkoutRoot) || isInsideBlockingDialog(el)) continue;
              if (!isPaymentFrameElement(el)) continue;
              const resolvedSrc = resolveFrameSrc(el);
              if (failedFrames[resolvedSrc] !== undefined) {
                failedPaymentFrameStatus = failedFrames[resolvedSrc];
                continue;
              }
              if (confirmedFrames.has(resolvedSrc)) {
                candidatePaymentFrames.push(el);
              } else {
                pendingPaymentFrames += 1;
              }
            }

            const candidateWalletControls = Array.from(
              document.querySelectorAll(
                "[data-shopify-buttoncontainer] button, [data-shopify-buttoncontainer] [role='button'], [data-shopify-buttoncontainer] iframe[src^='http'], shop-pay-wallet-button button, shop-pay-wallet-button iframe[src^='http']"
              )
            ).filter((el) => {
              if (isInAuxiliaryRegion(el, checkoutRoot) || isInsideBlockingDialog(el) || !isVisible(el)) {
                return false;
              }
              const r = el.getBoundingClientRect();
              if (r.width < 40 || r.height < 20) return false;
              if (el.tagName === "IFRAME") {
                const resolvedSrc = resolveFrameSrc(el);
                if (!resolvedSrc) return false;
                if (failedFrames[resolvedSrc] !== undefined) {
                  if (failedPaymentFrameStatus === null) failedPaymentFrameStatus = failedFrames[resolvedSrc];
                  return false;
                }
                if (!confirmedFrames.has(resolvedSrc)) {
                  pendingPaymentFrames += 1;
                  return false;
                }
              }
              return true;
            });

            const candidateActionBtns = Array.from(
              document.querySelectorAll('button, input[type="submit"], [role="button"]')
            ).filter(
              (el) =>
                !isInAuxiliaryRegion(el, checkoutRoot) &&
                !isInsideBlockingDialog(el) &&
                !isStandaloneEstimatorWidget(el) &&
                isRealCheckoutActionButton(el)
            );

            // Postal/ZIP inputs ONLY count when paired inside the SAME checkout form with a companion checkout control
            // (a real checkout action button, street/billing/cc input, contact email, or verified payment frame)
            const candidatePairedPostalInputs = Array.from(
              document.querySelectorAll(POSTAL_INPUT_SELECTOR)
            ).filter((el) => {
              if (
                isInAuxiliaryRegion(el, checkoutRoot) ||
                isInsideBlockingDialog(el) ||
                isStandaloneEstimatorWidget(el)
              ) {
                return false;
              }
              const form = el.closest("form");
              if (!form) return false;
              const hasCompanionInSameForm =
                candidateStrongInputs.some((other) => form.contains(other)) ||
                candidatePaymentFrames.some((other) => form.contains(other)) ||
                candidateActionBtns.some((other) => form.contains(other));
              return hasCompanionInSameForm;
            });

            const candidateInputs = [...candidateStrongInputs, ...candidatePairedPostalInputs];

            // Evaluate real shopper interactivity on every candidate control
            let interactivePrimaryInputs = 0;
            let enabledPrimaryInputs = 0;
            let coveredByModalCount = 0;

            for (const el of candidateInputs) {
              const res = checkInteractivity(el);
              if (res.enabled) enabledPrimaryInputs += 1;
              if (res.interactive) interactivePrimaryInputs += 1;
              if (res.coveredByModal) coveredByModalCount += 1;
            }

            let interactivePaymentControls = 0;
            let enabledPaymentControls = 0;
            for (const el of [...candidatePaymentFrames, ...candidateWalletControls]) {
              const res = checkInteractivity(el);
              if (res.enabled) enabledPaymentControls += 1;
              if (res.interactive) interactivePaymentControls += 1;
              if (res.coveredByModal) coveredByModalCount += 1;
            }

            let interactiveEmailInputs = 0;
            for (const el of candidateEmailInputs) {
              const res = checkInteractivity(el);
              if (res.interactive) interactiveEmailInputs += 1;
              if (res.coveredByModal) coveredByModalCount += 1;
            }

            let interactiveActionBtns = 0;
            let enabledActionBtns = 0;
            for (const el of candidateActionBtns) {
              const res = checkInteractivity(el);
              if (res.enabled) enabledActionBtns += 1;
              if (res.interactive) interactiveActionBtns += 1;
              if (res.coveredByModal) coveredByModalCount += 1;
            }

            // Collect checkout-scoped text (excluding auxiliary widgets & blocking dialogs!)
            const getScopedText = (root) => {
              if (!root) return "";
              const parts = [];
              const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
              let node;
              while ((node = walker.nextNode())) {
                const parent = node.parentElement;
                if (!parent || !isVisible(parent)) continue;
                if (isInAuxiliaryRegion(parent, root) || isInsideBlockingDialog(parent)) continue;
                const t = (node.nodeValue || "").replace(/\s+/g, " ").trim();
                if (t) parts.push(t);
              }
              return parts.join(" ");
            };

            const checkoutScopedText = `${document.title || ""} ${getScopedText(checkoutRoot)}`.trim();
            const hasOrderSummaryText =
              /\b(?:order summary|subtotal|shipping method|delivery method|payment method|billing address|shipping address|contact information|bestellübersicht|zwischensumme|versandart|zahlungsmethode|lieferadresse)\b/i.test(
                checkoutScopedText
              );

            const hasInteractiveControls = Boolean(
              interactivePrimaryInputs > 0 ||
                interactivePaymentControls > 0 ||
                (interactiveEmailInputs > 0 &&
                  !hasPasswordField &&
                  (hasOrderSummaryText || interactiveActionBtns > 0)) ||
                (interactiveActionBtns > 0 && hasOrderSummaryText)
            );

            const hadControlsCoveredByDialog = Boolean(
              !hasInteractiveControls &&
                coveredByModalCount > 0 &&
                (enabledPrimaryInputs > 0 ||
                  enabledPaymentControls > 0 ||
                  enabledActionBtns > 0 ||
                  candidateEmailInputs.length > 0)
            );

            const blockingDialogEl = blockingDialogs[0] || null;
            const modalBlocksCheckout = Boolean(
              hadControlsCoveredByDialog ||
                (blockingDialogEl &&
                  (!hasInteractiveControls ||
                    blockingDialogEl.getAttribute("aria-modal") === "true" ||
                    blockingDialogEl.getAttribute("role") === "alertdialog" ||
                    coveredByModalCount > 0))
            );

            // 3. Checkout-scoped outage/error detection (NEVER triggered by unrelated gift-wrap / optional store-pickup / promo / upsell notices!)
            let unavailableReason = "";
            const errorCandidates = Array.from(
              (checkoutRoot || document.body).querySelectorAll(
                '[role="alert"], [aria-live="assertive"], h1, h2, p, .error, .checkout-error, [class*="error" i], [class*="unavailable" i], [class*="outage" i], [class*="maintenance" i]'
              )
            ).filter(
              (el) => isVisible(el) && !isInAuxiliaryRegion(el, checkoutRoot) && !isInsideBlockingDialog(el)
            );

            if (blockingDialogEl) errorCandidates.unshift(blockingDialogEl);

            const isOptionalFulfilmentOrAddonContext = (el, txt) => {
              if (CHECKOUT_WIDE_OUTAGE_RE.test(txt)) return false;
              if (OPTIONAL_ADDON_NOTICE_RE.test(txt)) return true;
              // Also check immediate card/option container (e.g. `<section><h3>Store pickup</h3><p role="alert">Currently unavailable</p></section>`)
              const container = el.closest(
                'section, fieldset, li, label, [role="radiogroup"], [class*="pickup" i], [class*="delivery" i], [class*="shipping" i], [class*="gift" i], [class*="promo" i], [class*="option" i], [class*="method" i], [class*="fulfil" i], [class*="notice" i]'
              );
              if (container && container !== checkoutRoot && !container.contains(checkoutRoot)) {
                const ctxTxt = (container.innerText || "").replace(/\s+/g, " ").trim();
                if (ctxTxt.length <= 360 && OPTIONAL_ADDON_NOTICE_RE.test(ctxTxt) && !CHECKOUT_WIDE_OUTAGE_RE.test(ctxTxt)) {
                  return true;
                }
              }
              return false;
            };

            for (const el of errorCandidates) {
              const txt = (el.innerText || "").replace(/\s+/g, " ").trim();
              if (!txt || txt.length > 500) continue;
              // Skip optional add-on & fulfilment notices (gift wrap unavailable, store pickup unavailable, promo unavailable, etc.)
              if (isOptionalFulfilmentOrAddonContext(el, txt)) {
                continue;
              }
              const wide = txt.match(CHECKOUT_WIDE_OUTAGE_RE);
              if (wide) {
                unavailableReason = wide[0];
                break;
              }
              const isCheckoutLevelBanner = Boolean(
                el.matches(
                  '[role="alert"], [role="alertdialog"], [aria-modal="true"], h1, h2, .checkout-error, [class*="checkout-unavailable" i], [class*="outage" i]'
                ) || !hasInteractiveControls
              );
              if (isCheckoutLevelBanner) {
                const gen = txt.match(GENERIC_OUTAGE_RE);
                if (gen) {
                  unavailableReason = gen[0];
                  break;
                }
              }
            }

            if (!unavailableReason) {
              const wideScoped = checkoutScopedText.match(CHECKOUT_WIDE_OUTAGE_RE);
              if (wideScoped) {
                unavailableReason = wideScoped[0];
              }
            }

            // 4. Checkout-scoped loading detection (NEVER triggered by an unrelated sidebar/recommendations spinner!)
            const checkoutSelfBusy = Boolean(
              checkoutRoot &&
                (checkoutRoot.getAttribute("aria-busy") === "true" ||
                  checkoutRoot.getAttribute("data-loading") === "true")
            );
            const scopedLoaderEls = Array.from(
              (checkoutRoot || document.body).querySelectorAll(
                '[aria-busy="true"], [role="progressbar"], [data-loading="true"], .spinner, .loading-spinner, [class*="skeleton" i], [class*="loading-shell" i]'
              )
            ).filter((el) => {
              if (!isVisible(el)) return false;
              if (isInAuxiliaryRegion(el, checkoutRoot) || isInsideBlockingDialog(el)) return false;
              const txt = (el.innerText || el.getAttribute("aria-label") || "").replace(/\s+/g, " ");
              if (txt && OPTIONAL_ADDON_NOTICE_RE.test(txt)) return false;
              return true;
            });

            const loadingTextMatch = checkoutScopedText.match(CHECKOUT_LOADING_TEXT_RE);
            const checkoutLoadingActive = Boolean(
              checkoutSelfBusy ||
                (!hasInteractiveControls && (scopedLoaderEls.length > 0 || Boolean(loadingTextMatch)))
            );

            return {
              productStillOnScreen: hasVisibleProductForm && !hasInteractiveControls,
              unavailableReason,
              failedPaymentFrameStatus,
              pendingPaymentFrames,
              blockedByDialog: modalBlocksCheckout,
              blockingDialogText: blockingDialogEl
                ? (blockingDialogEl.innerText || "").replace(/\s+/g, " ").trim().slice(0, 90)
                : "",
              checkoutLoadingActive,
              loadingReason: loadingTextMatch
                ? loadingTextMatch[0]
                : checkoutSelfBusy || scopedLoaderEls.length > 0
                  ? "checkout loading indicator active"
                  : "",
              hasInteractiveControls,
            };
          }, frameState)
          .catch(() => ({
            productStillOnScreen: false,
            unavailableReason: "",
            failedPaymentFrameStatus: null,
            pendingPaymentFrames: 0,
            blockedByDialog: false,
            blockingDialogText: "",
            checkoutLoadingActive: false,
            loadingReason: "",
            hasInteractiveControls: false,
          }));
      };

      let domInspection = await inspectCheckoutDom();
      // Give slow SPA checkouts & payment iframes up to 3.6s to finish hydrating/responding (wakes up immediately!)
      const HYDRATION_TIMEOUT_MS = 3600;
      const PAYMENT_FRAME_WAIT_MS = 2000;
      if (
        !domInspection.productStillOnScreen &&
        !domInspection.unavailableReason &&
        domInspection.failedPaymentFrameStatus === null &&
        !domInspection.blockedByDialog &&
        (domInspection.checkoutLoadingActive ||
          !domInspection.hasInteractiveControls ||
          domInspection.pendingPaymentFrames > 0)
      ) {
        const settleStart = Date.now();
        while (Date.now() - settleStart < HYDRATION_TIMEOUT_MS) {
          // If interactive controls are ready and only waiting on an optional third-party frame beyond 2s, don't stall
          if (
            domInspection.hasInteractiveControls &&
            !domInspection.checkoutLoadingActive &&
            domInspection.pendingPaymentFrames > 0 &&
            Date.now() - settleStart >= PAYMENT_FRAME_WAIT_MS
          ) {
            break;
          }
          await page.waitForTimeout(150);
          domInspection = await inspectCheckoutDom();
          if (
            domInspection.unavailableReason ||
            domInspection.failedPaymentFrameStatus !== null ||
            domInspection.blockedByDialog ||
            (domInspection.hasInteractiveControls &&
              !domInspection.checkoutLoadingActive &&
              domInspection.pendingPaymentFrames === 0)
          ) {
            break;
          }
        }
      }

      if (domInspection.productStillOnScreen) {
        return {
          attempted: true,
          confirmed: false,
          state: "attempted_not_reached",
          httpStatus: checkoutNavTerminalStatus,
          gate: "",
          url: "",
          method: "Not reached (URL changed to /checkout but product page remained on screen)",
        };
      }
      // ALWAYS check for Login / OTP gates EVEN on HTTP 200 /checkout!
      const checkoutPageGate = await detectOtpOrLoginGate();
      if (checkoutPageGate) {
        return {
          attempted: true,
          confirmed: false,
          state: "blocked",
          httpStatus: checkoutNavTerminalStatus,
          gate: checkoutPageGate,
          url: "",
          method: "Blocked by OTP / Login gate on checkout route",
        };
      }
      // Failed payment iframe (HTTP 503 / 5xx / 4xx / network failure) ALWAYS fails checkout!
      if (domInspection.failedPaymentFrameStatus !== null) {
        return {
          attempted: true,
          confirmed: false,
          state: "failed",
          httpStatus: domInspection.failedPaymentFrameStatus || checkoutNavTerminalStatus,
          gate: "",
          url: "",
          method: `Payment iframe failed to load (HTTP ${domInspection.failedPaymentFrameStatus || "network_error"})`,
        };
      }
      // Active checkout-level outage ALWAYS takes precedence over any retained container or partial DOM!
      if (domInspection.unavailableReason) {
        return {
          attempted: true,
          confirmed: false,
          state: "failed",
          httpStatus: checkoutNavTerminalStatus,
          gate: "",
          url: "",
          method: `Checkout unavailable (${domInspection.unavailableReason})`,
        };
      }
      // Blocking modal dialog covering checkout controls!
      if (domInspection.blockedByDialog) {
        return {
          attempted: true,
          confirmed: false,
          state: "blocked",
          httpStatus: checkoutNavTerminalStatus,
          gate: "blocking_dialog",
          url: "",
          method: `Blocked by modal dialog covering checkout controls${domInspection.blockingDialogText ? ` (${domInspection.blockingDialogText})` : ""}`,
        };
      }
      // Distinct timeout outcome when checkout form is STILL loading after 3.6s!
      if (domInspection.checkoutLoadingActive) {
        return {
          attempted: true,
          confirmed: false,
          state: "timed_out",
          httpStatus: checkoutNavTerminalStatus,
          gate: "",
          url: "",
          method: `Checkout timed out loading (${domInspection.loadingReason || "still loading after 3.6s"})`,
        };
      }
      if (!domInspection.hasInteractiveControls) {
        return {
          attempted: true,
          confirmed: false,
          state: "failed",
          httpStatus: checkoutNavTerminalStatus,
          gate: "",
          url: "",
          method: "Checkout route loaded without interactive checkout controls",
        };
      }
    } else {
      // Check if an unmistakable embedded checkout shell with INTERACTIVE controls opened (never bare containers or broken payment frames!)
      try {
        const confirmedFrameUrls = [];
        for (const [normUrl, status] of subframeStatusByUrl.entries()) {
          if (status >= 200 && status < 300) confirmedFrameUrls.push(normUrl);
        }
        reachedCheckoutComponent = await page.evaluate((confirmedList) => {
          const confirmed = new Set(confirmedList || []);
          const isVisible = (el) => {
            if (!el || el.closest('[aria-hidden="true"], [inert], [hidden]')) return false;
            const st = window.getComputedStyle(el);
            const r = el.getBoundingClientRect();
            return st.display !== "none" && st.visibility !== "hidden" && r.width > 12 && r.height > 12;
          };
          const isUsable = (el) =>
            isVisible(el) &&
            !el.disabled &&
            el.getAttribute("aria-disabled") !== "true" &&
            !el.closest('fieldset[disabled], [aria-busy="true"]');
          const hasProductForm = Array.from(
            document.querySelectorAll('form[action*="/cart/add"], button[name="add"]')
          ).some(isVisible);
          if (hasProductForm) return false;
          return Array.from(
            document.querySelectorAll(
              'input[autocomplete="shipping street-address"], input[name*="checkout[email]"], input[name*="checkout[shipping"], iframe[src*="card-fields" i]'
            )
          ).some((el) => {
            if (!isUsable(el)) return false;
            if (el.tagName === "IFRAME") {
              const raw = String(el.getAttribute("src") || "").trim();
              if (!raw || /^about:blank$/i.test(raw)) return false;
              let resolved = raw.split("#")[0];
              try {
                const u = new URL(raw, window.location.href);
                u.hash = "";
                resolved = u.href;
              } catch {}
              if (!confirmed.has(resolved)) return false;
            }
            const r = el.getBoundingClientRect();
            const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
            return !hit || hit === el || el.contains(hit) || hit.contains(el);
          });
        }, confirmedFrameUrls);
      } catch {}
    }

    const currentUrl = page.url();
    const confirmed = Boolean(reachedCheckoutUrl || reachedCheckoutComponent);
    const gate = confirmed ? "" : await detectOtpOrLoginGate();
    return {
      attempted: true,
      confirmed,
      state: confirmed ? "verified" : gate ? "blocked" : "attempted_not_reached",
      httpStatus: checkoutNavTerminalStatus,
      gate,
      url: confirmed ? currentUrl : "",
      method: reachedCheckoutUrl
        ? "route:/checkout"
        : reachedCheckoutComponent
          ? "dom:checkout_component"
          : gate
            ? "Blocked by OTP / Login gate"
            : "Not reached (stayed on prior page)",
    };
  } finally {
    page.off("response", onCheckoutNavResponse);
    page.off("requestfailed", onSubframeRequestFailed);
  }
}

export function redactPreviewParamsInText(input) {
  let s = String(input ?? "");
  if (!s) return s;
  s = s.replace(/[a-z0-9-]+\.shopifypreview\.com/gi, "redacted.shopifypreview.com");
  s = s.replace(
    /([?&])(?:preview_theme_id|pb|key|token|_ab|_fd|_sc)=[^&#\s"'<>)]*/gi,
    (_match, sep) => (sep === "?" ? "?" : "")
  );
  s = s
    .replace(/\?&+/g, "?")
    .replace(/\?(?=[\s"'<>)\]]|$)/g, "")
    .replace(/&&+/g, "&");
  s = s.replace(
    /(%(?:3F|26))(?:preview_theme_id|pb|key|token|_ab|_fd|_sc)%3D[^%&#\s"'<>)]*/gi,
    ""
  );
  return s;
}

export function buildProofCardHtml(result, coverageOverride = null) {
  const esc = (s) =>
    redactPreviewParamsInText(s)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;");

  const cov = coverageOverride || evaluateResultCoverage(result);
  const isWebsiteMode = result.siteType === "website";

  const bugRows = (result.criticalBugs || [])
    .map(
      (b) => `
      <div class="bug">
        <span class="badge">${esc(b.code)}</span>
        <span class="stage">${esc(b.stage)}</span>
        <div class="detail">${esc(b.detail)}</div>
        <div class="url">${esc(b.url)}</div>
      </div>`
    )
    .join("");

  const sampleHits = [
    ...(result.ga4SampleHits || []),
    ...(result.metaSampleHits || []),
    ...(result.extraSampleHits || []),
  ]
    .slice(0, 10)
    .map((h) => `<li><code>${esc(h)}</code></li>`)
    .join("");

  const unconfirmedItems = (cov.missingSteps || [])
    .slice(0, 4)
    .map((step) => `<li class="reason-item">${esc(step)}</li>`)
    .join("");

  const statusBlock =
    cov.verdict === "fail" && (result.criticalBugs || []).length > 0
      ? bugRows
      : cov.verdict === "pass"
        ? `<div class="pass-box">
            <span class="badge-pass">${esc(cov.headline)}</span>
            <div class="detail-pass">${esc(cov.explanation)}</div>
           </div>`
        : `<div class="warn-box">
            <span class="badge-warn">${esc(cov.headline)}</span>
            <div class="detail-warn">${esc(cov.explanation)}</div>
            ${unconfirmedItems ? `<ul class="reason-list">${unconfirmedItems}</ul>` : ""}
           </div>`;

  const checkoutStatusLabel =
    typeof result.checkoutHttpStatus === "number" && result.checkoutHttpStatus >= 400
      ? `Failed (HTTP ${result.checkoutHttpStatus})`
      : result.checkoutState === "timed_out" || /timed out loading/i.test(String(result.checkoutMethod || ""))
        ? "Timed out loading"
        : result.checkoutState === "failed" ||
            /unavailable|without (?:a rendered checkout view|usable checkout controls|interactive checkout controls)|loading shell|failed to load/i.test(
              String(result.checkoutMethod || "")
            )
          ? "Failed / Unavailable"
          : cov.checkoutInitiated
            ? "Verified"
            : result.checkoutConfirmed
              ? "Signal unconfirmed"
              : result.checkoutState === "blocked" ||
                  result.checkoutGate === "otp_login_required" ||
                  result.checkoutGate === "blocking_dialog"
                ? result.checkoutGate === "blocking_dialog"
                  ? "Blocked (Modal Dialog)"
                  : "Blocked (OTP/Login Gate)"
                : result.checkoutState === "attempted_not_reached" || result.checkoutAttempted
                  ? "Attempted (Not reached)"
                  : "Not tested";

  return `<!doctype html>
  <html>
  <head>
    <meta charset="utf-8" />
    <style>
      body { margin: 0; font-family: -apple-system, BlinkMacSystemFont, "Inter", sans-serif; background: #0a0a0a; color: #e5e5e5; padding: 32px; }
      .card { background: #141414; border: 1px solid #262626; border-radius: 24px; padding: 32px; box-shadow: 0 24px 60px rgba(0,0,0,.5); }
      .top { display: flex; justify-content: space-between; align-items: center; border-bottom: 1px solid #262626; padding-bottom: 16px; margin-bottom: 22px; }
      .brand { font-weight: 700; font-size: 20px; color: #ffffff; letter-spacing: -0.03em; }
      .brand span { color: #a3a3a3; font-weight: 400; }
      .brand .dot { display: inline-block; width: 6px; height: 6px; border-radius: 2px; background: #10b981; margin-left: 3px; vertical-align: baseline; }
      .meta { font-size: 12px; color: #8c8c8c; font-family: ui-monospace, monospace; }
      h1 { margin: 0 0 8px; font-size: 26px; color: #ffffff; letter-spacing: -0.02em; }
      .sub { font-size: 12.5px; color: #a3a3a3; margin-bottom: 20px; line-height: 1.6; font-family: ui-monospace, monospace; }
      .bug { background: #1b1215; border: 1px solid rgba(244,63,94,.35); border-radius: 16px; padding: 16px 18px; margin-bottom: 12px; }
      .badge { display: inline-block; background: #f43f5e; color: #fff; font-size: 10.5px; font-weight: 700; padding: 3px 10px; border-radius: 999px; margin-right: 8px; font-family: ui-monospace, monospace; }
      .stage { font-size: 11px; color: #fda4af; text-transform: uppercase; letter-spacing: .6px; font-family: ui-monospace, monospace; }
      .detail { font-size: 14px; color: #fff1f2; margin-top: 8px; font-weight: 500; line-height: 1.5; }
      .pass-box { background: #0d1f19; border: 1px solid rgba(16,185,129,.35); border-radius: 16px; padding: 16px 18px; margin-bottom: 12px; }
      .badge-pass { display: inline-block; background: #10b981; color: #052e1f; font-size: 10.5px; font-weight: 700; padding: 3px 10px; border-radius: 999px; font-family: ui-monospace, monospace; }
      .detail-pass { font-size: 14px; color: #d1fae5; margin-top: 8px; line-height: 1.5; }
      .warn-box { background: #1f190d; border: 1px solid rgba(245,158,11,.35); border-radius: 16px; padding: 16px 18px; margin-bottom: 12px; }
      .badge-warn { display: inline-block; background: #f59e0b; color: #1c1304; font-size: 10.5px; font-weight: 700; padding: 3px 10px; border-radius: 999px; font-family: ui-monospace, monospace; }
      .detail-warn { font-size: 14px; color: #fef3c7; margin-top: 8px; line-height: 1.5; }
      .reason-list { margin: 10px 0 0; padding-left: 18px; font-size: 12px; color: #fde68a; line-height: 1.6; }
      .url { font-size: 11px; color: #8c8c8c; margin-top: 4px; word-break: break-all; font-family: ui-monospace, monospace; }
      .section-title { font-size: 11.5px; text-transform: uppercase; letter-spacing: .8px; color: #10b981; margin: 22px 0 10px; font-weight: 600; font-family: ui-monospace, monospace; }
      ul { margin: 0; padding-left: 18px; font-size: 12px; color: #d4d4d4; line-height: 1.8; }
      code { background: #0a0a0a; border: 1px solid #242424; padding: 2px 8px; border-radius: 8px; color: #e5e5e5; word-break: break-all; font-family: ui-monospace, monospace; }
    </style>
  </head>
  <body>
    <div class="card">
      <div class="top">
        <div class="brand">Pixel<span>Warden</span><span class="dot"></span></div>
        <div class="meta">VERIFIED BROWSER AUDIT · ${esc(result.scannedAt)}</div>
      </div>
      <h1>${esc(result.domain)}</h1>
      <div class="sub">
        Mode: ${esc(result.detectedPlatform || (isWebsiteMode ? "Website" : "Ecommerce"))} &nbsp;|&nbsp;
        GA4 IDs: ${esc((result.ga4Ids || []).join(", ") || "None")} &nbsp;|&nbsp;
        Meta Pixels: ${esc((result.metaIds || []).join(", ") || "None")} &nbsp;|&nbsp;
        Consent: ${esc(result.consentAccepted || "No banner")}<br/>
        ${
          isWebsiteMode
            ? `Secondary Page: ${esc(result.secondaryPageUrl || "None discovered")} &nbsp;|&nbsp; Verified: ${esc(result.secondaryPageVerified ? "Yes" : "No")} &nbsp;|&nbsp; Google Ads: ${esc((result.googleAdsIds || []).join(", ") || "None")} &nbsp;|&nbsp; LinkedIn: ${esc((result.linkedinIds || []).join(", ") || "None")}`
            : `Product URL: ${esc(result.productUrl || "None discovered")} &nbsp;|&nbsp; ATC Verified: ${esc(result.atcConfirmed ? "Yes" : "No")} &nbsp;|&nbsp; Checkout: ${esc(checkoutStatusLabel)} &nbsp;|&nbsp; Browser event_id: ${esc(
                result.metaConversionEventCount > 0
                  ? `${result.metaEventIdCount}/${result.metaConversionEventCount} present`
                  : "n/a"
              )}`
        }
      </div>
      ${statusBlock}
      <div class="section-title">Intercepted Network Beacons (Exact Browser Capture)</div>
      <ul>${sampleHits || "<li>No ad or analytics tracking beacons observed</li>"}</ul>
    </div>
  </body>
  </html>`;
}

export async function renderProofCard(browser, result, outPath, coverageOverride = null) {
  const page = await browser.newPage({ viewport: { width: 1100, height: 740 } });
  const html = buildProofCardHtml(result, coverageOverride);
  await page.setContent(html, { waitUntil: "load" });
  await page.screenshot({ path: outPath, fullPage: true });
  await page.close();
}

function appendPreviewParamIfNeeded(rawUrl, previewThemeId, expectedDomain) {
  if (!rawUrl || !previewThemeId) return rawUrl;
  try {
    const u = new URL(rawUrl);
    const cleanHost = u.hostname.replace(/^www\./i, "").toLowerCase();
    const cleanDom = String(expectedDomain || "").replace(/^www\./i, "").toLowerCase();
    if (cleanHost === cleanDom || cleanHost.endsWith(`.${cleanDom}`)) {
      if (!u.searchParams.has("preview_theme_id")) {
        u.searchParams.set("preview_theme_id", previewThemeId);
      }
      return u.href;
    }
  } catch {}
  return rawUrl;
}

export async function scanDomain(browser, target, opts = {}) {
  const { domain, notes } = target;
  const rawTargetUrl = target.targetUrl && /^https?:\/\//i.test(target.targetUrl) ? target.targetUrl : "";
  const homeUrl = rawTargetUrl || `https://${domain}`;
  let previewThemeId = "";
  let isShopifyPreviewHost = false;
  let targetUrlIsProduct = false;
  try {
    const parsedTarget = new URL(homeUrl);
    previewThemeId =
      parsedTarget.searchParams.get("preview_theme_id") ||
      parsedTarget.searchParams.get("pb") ||
      "";
    const h = parsedTarget.hostname.toLowerCase();
    isShopifyPreviewHost =
      h.endsWith(".shopifypreview.com") || h === "shopifypreview.com";
    targetUrlIsProduct = /\/products?\/[^/?#]+|\/p\/[^/?#]+|\/item\/[^/?#]+/i.test(parsedTarget.pathname);
  } catch {}
  const isPreviewUrl = Boolean(previewThemeId || isShopifyPreviewHost);
  const scannedAt = new Date().toISOString();
  const skipProof = Boolean(opts.skipProof);
  const allowLocalhost = Boolean(opts.allowLocalhost);

  const context = await browser.newContext({
    userAgent:
      "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
    viewport: { width: 1440, height: 900 },
    locale: "en-US",
  });
  const page = await context.newPage();
  const dnsSafeCache = new Map();
  await context.route("**/*", async (route) => {
    const req = route.request();
    const rType = req.resourceType();
    const reqUrl = req.url();
    // Skip heavy non-tracking font/video streams AND static product hero photos (.jpg/.webp/.avif)
    // to dramatically accelerate storefront loads while NEVER touching tracking pixels (1x1 .gif, /tr, /collect, etc.)!
    if (rType === "font" || rType === "media") {
      await route.abort().catch(() => {});
      return;
    }
    if (
      rType === "image" &&
      /\.(?:jpe?g|webp|avif)(?:\?|$)/i.test(reqUrl) &&
      !/(?:google-analytics|googletagmanager|doubleclick|facebook|tiktok|pinterest|snapchat|klaviyo|linkedin|\/collect|\/tr\b|\/g\/c)/i.test(
        reqUrl
      )
    ) {
      await route.abort().catch(() => {});
      return;
    }
    if (allowLocalhost) {
      try {
        const u = new URL(reqUrl);
        if (u.hostname === "127.0.0.1" || u.hostname === "localhost") {
          await route.continue().catch(() => {});
          return;
        }
      } catch {}
    }
    const ok = await checkScannerRouteSafety(reqUrl, dnsSafeCache);
    if (!ok) {
      await route.abort("blockedbyclient").catch(() => {});
      return;
    }
    await route.continue().catch(() => {});
  });

  const scanStartedAt = Date.now();
  let firstEvidenceMs = null;
  const timingMs = {
    firstEvidenceMs: null,
    homepageMs: 0,
    consentMs: 0,
    productMs: 0,
    cartMs: 0,
    checkoutMs: 0,
    pngMs: 0,
    totalBrowserMs: 0,
  };

  let stageGA4 = [];
  let stageMeta = [];
  let stageTikTok = [];
  let stageGoogleAds = [];
  let stagePinterest = [];
  let stageSnapchat = [];
  let stageKlaviyo = [];
  let stageLinkedIn = [];
  let stageGtmErrors = [];
  let stageCollectorErrors = [];
  const homeActionId = "nav_home_1";
  let productActionId = "";
  let currentStageName = "homepage";
  let currentActionId = homeActionId;
  let atcActionId = "";
  let checkoutActionId = "";
  let checkoutBeaconObserved = false;
  let checkoutHttpStatus = null;
  let lastAnalyticsEventAt = 0;
  const reqToEvents = new WeakMap();
  const cartApiHitRef = {
    hit: false,
    url: "",
    rejectedReason: "",
    ambiguous: false,
    ambiguousReason: "",
    pendingChecks: [],
  };

  // Context-level listeners catch main frame, sandboxed iframes, AND Web Workers!
  context.on("request", (req) => {
    // Follow HTTP 3xx redirect chains to the same tracked event records without double-counting
    const prevReq = typeof req.redirectedFrom === "function" ? req.redirectedFrom() : null;
    if (prevReq && reqToEvents.has(prevReq)) {
      reqToEvents.set(req, reqToEvents.get(prevReq));
      return;
    }

    const url = req.url();
    const postData = req.postData() || "";
    const parsedForReq = [];

    const ga4 = parseGA4Request(url, postData);
    if (ga4.length) {
      stageGA4.push(...ga4);
      parsedForReq.push(...ga4);
    }
    const meta = parseMetaRequest(url, postData);
    if (meta) {
      stageMeta.push(meta);
      parsedForReq.push(meta);
    }
    const tt = parseTikTokRequest(url, postData);
    if (tt) {
      stageTikTok.push(tt);
      parsedForReq.push(tt);
    }
    const gads = parseGoogleAdsRequest(url, postData);
    if (gads) {
      stageGoogleAds.push(gads);
      parsedForReq.push(gads);
    }
    const pin = parsePinterestRequest(url, postData);
    if (pin) {
      stagePinterest.push(pin);
      parsedForReq.push(pin);
    }
    const snap = parseSnapchatRequest(url, postData);
    if (snap) {
      stageSnapchat.push(snap);
      parsedForReq.push(snap);
    }
    const klav = parseKlaviyoRequest(url, postData);
    if (klav) {
      stageKlaviyo.push(klav);
      parsedForReq.push(klav);
    }
    const li = parseLinkedInRequest(url, postData);
    if (li) {
      stageLinkedIn.push(li);
      parsedForReq.push(li);
    }

    if (parsedForReq.length > 0) {
      const now = Date.now();
      if (firstEvidenceMs === null) {
        firstEvidenceMs = now - scanStartedAt;
        timingMs.firstEvidenceMs = firstEvidenceMs;
      }
      for (const ev of parsedForReq) {
        // Product-view events (`view_item` / `ViewContent`) arriving late while still on the
        // product page during Add-to-Cart testing were produced by the product navigation,
        // NOT the cart click — attribute them cleanly to `product_page` + `productActionId`!
        if (
          currentStageName === "add_to_cart" &&
          productActionId &&
          (ev.event === "view_item" || ev.event === "ViewContent")
        ) {
          ev.stage = "product_page";
          ev.actionId = productActionId;
        } else {
          ev.stage = currentStageName;
          ev.actionId = currentActionId;
        }
      }
      lastAnalyticsEventAt = now;
      reqToEvents.set(req, parsedForReq);
    }
  });

  context.on("requestfailed", (req) => {
    const tracked = reqToEvents.get(req);
    if (!tracked || tracked.length === 0) return;
    const errText = req.failure()?.errorText || "request_failed";
    // Only flag unambiguous hard transport/DNS/TLS failures; ignore Chromium's benign
    // ERR_ABORTED / generic ERR_FAILED on no-cors keepalive/sendBeacon unload pings!
    const isHardTransportFailure =
      /ERR_NAME_NOT_RESOLVED|ERR_CONNECTION_REFUSED|ERR_CONNECTION_RESET|ERR_TIMED_OUT|ERR_CERT_|ERR_SSL_|ERR_TUNNEL_CONNECTION_FAILED|ERR_INTERNET_DISCONNECTED/i.test(
        errText
      );
    if (!isHardTransportFailure) return;
    for (const ev of tracked) {
      ev.deliveryState = "failed";
      ev.failureReason = errText;
      stageCollectorErrors.push({
        platform: ev.platform,
        pixelId: ev.tid || ev.pixelId || "",
        event: ev.event || "",
        status: errText,
        url: ev.endpointUrl || req.url().slice(0, 160),
        stage: currentStageName,
      });
    }
  });

  context.on("response", (res) => {
    const req = res.request();
    const url = res.url();
    const status = res.status();

    // Update HTTP delivery status for any tracked analytics/ad beacon:
    // ONLY terminal HTTP 2xx confirms collector acceptance; 3xx redirects remain `attempted`
    // until a terminal 2xx response arrives on the followed request!
    const tracked = reqToEvents.get(req);
    if (tracked && tracked.length > 0) {
      for (const ev of tracked) {
        if (status >= 200 && status < 300) {
          ev.httpStatus = status;
          ev.deliveryState = "endpoint_accepted";
        } else if (status >= 300 && status < 400) {
          ev.redirectStatus = status;
          if (ev.deliveryState !== "endpoint_accepted" && ev.deliveryState !== "failed") {
            ev.httpStatus = status;
            ev.deliveryState = "attempted";
          }
        } else if (status >= 400) {
          ev.httpStatus = status;
          ev.deliveryState = "failed";
          ev.failureReason = `HTTP ${status}`;
          stageCollectorErrors.push({
            platform: ev.platform,
            pixelId: ev.tid || ev.pixelId || "",
            event: ev.event || "",
            status,
            url: ev.endpointUrl || url.slice(0, 160),
            stage: currentStageName,
          });
        }
      }
    }

    if (
      (url.includes("googletagmanager.com/gtm.js") ||
        url.includes("googletagmanager.com/gtag/js")) &&
      status >= 400
    ) {
      stageGtmErrors.push({ url, status });
    }

    // Cart mutation classification by browser resource type + HTTP method (NEVER excludes `/cart/add.js`!)
    const reqMethod = req.method().toUpperCase();
    const resourceType = req.resourceType();
    const isMediaOrStyle =
      resourceType === "image" ||
      resourceType === "stylesheet" ||
      resourceType === "font" ||
      resourceType === "media" ||
      resourceType === "script";
    const isMutationMethod = reqMethod === "POST" || reqMethod === "PUT";
    let postBody = "";
    if (!isMediaOrStyle && isMutationMethod) {
      try {
        postBody = req.postData() || "";
      } catch {}
    }
    const isAnalyticsHost =
      /(?:google-analytics|googletagmanager|doubleclick|facebook\.com|facebook\.net|tiktok\.com|pinterest\.com|snapchat\.com|klaviyo\.com|linkedin\.com|clarity\.ms|reddit\.com|bat\.bing\.com|criteo\.com|taboola\.com|adroll\.com|a\.run\.app\/events|cloud\.run\/events)/i.test(
        url
      );

    const isShopifyOrRestCartUrl =
      !isMediaOrStyle &&
      !isAnalyticsHost &&
      isMutationMethod &&
      (/\/cart\/(?:add|change|update)(?:\.js|\.json)?(?:\?|$)/i.test(url) ||
        /wc-ajax=add_to_cart/i.test(url) ||
        /\/wp-json\/wc\/store\/.*cart\/add-item/i.test(url) ||
        /\/checkout\/cart\/add/i.test(url) ||
        /\/remote\/v1\/cart\/add/i.test(url) ||
        /\/api\/storefront\/carts/i.test(url) ||
        /\/api\/.*(?:cart|bag|basket).*(?:add|item|create|update)/i.test(url));

    const isCartGraphql =
      !isMediaOrStyle &&
      !isAnalyticsHost &&
      isMutationMethod &&
      (/(?:graphql|gql).*(?:cartLinesAdd|createCart|cartCreate|addToCart|addItemToCart|addProductsToCart)/i.test(url) ||
        (Boolean(postBody) &&
          /(?:graphql|gql|storefront|cart)/i.test(url) &&
          /\b(?:createCart|cartCreate|cartLinesAdd|addToCart|addItemToCart|addCartLines|addProductsToCart)\b/i.test(postBody)));

    if (isShopifyOrRestCartUrl || isCartGraphql) {
      const checkPromise = (async () => {
        let bodyText = "";
        try {
          bodyText = await res.text();
        } catch {}
        const verdict = validateCartApiResponse({
          url,
          status,
          text: bodyText,
          isGraphql: isCartGraphql,
        });
        if (verdict.confirmed) {
          cartApiHitRef.hit = true;
          cartApiHitRef.url = url.slice(0, 120);
          cartApiHitRef.rejectedReason = "";
          cartApiHitRef.ambiguous = false;
          cartApiHitRef.ambiguousReason = "";
        } else if (verdict.rejected && !cartApiHitRef.hit) {
          cartApiHitRef.rejectedReason = verdict.reason || `HTTP ${status}`;
        } else if (verdict.ambiguous && !cartApiHitRef.hit && !cartApiHitRef.rejectedReason) {
          cartApiHitRef.ambiguous = true;
          cartApiHitRef.ambiguousReason = verdict.reason || `HTTP ${status}`;
        }
      })();
      cartApiHitRef.pendingChecks.push(checkPromise);
    }
  });

  const allCritical = [];
  const allWarnings = [];
  const allGa4 = [];
  const allMeta = [];
  const allTikTok = [];
  const allGoogleAds = [];
  const allPinterest = [];
  const allSnapchat = [];
  const allKlaviyo = [];
  const allLinkedIn = [];
  let propertyConsentStates = [];
  let observationWindowTruncated = false;
  let siteType = "ecommerce";
  let detectedPlatform = "Website";
  let botBlocked = false;
  let botBlockReason = "";
  let productUrl = "";
  let secondaryPageUrl = "";
  let secondaryPageVerified = false;
  let consentAccepted = "";
  let atcConfirmed = false;
  let atcMethod = "";
  let checkoutAttempted = false;
  let checkoutState = "not_attempted";
  let checkoutConfirmed = false;
  let checkoutGate = "";
  let checkoutMethod = "Not triggered";
  let checkoutUrl = "";
  let status = "OK";

  const flushStageExtra = () => {
    allGoogleAds.push(...stageGoogleAds);
    allPinterest.push(...stagePinterest);
    allSnapchat.push(...stageSnapchat);
    allKlaviyo.push(...stageKlaviyo);
    allLinkedIn.push(...stageLinkedIn);
  };
  const resetStageBuffers = (nextStage = "homepage", nextActionId = "") => {
    currentStageName = nextStage;
    currentActionId = nextActionId || `${nextStage}_${Date.now()}`;
    stageGA4 = [];
    stageMeta = [];
    stageTikTok = [];
    stageGoogleAds = [];
    stagePinterest = [];
    stageSnapchat = [];
    stageKlaviyo = [];
    stageLinkedIn = [];
    stageGtmErrors = [];
    stageCollectorErrors = [];
  };

  try {
    // === STAGE 1: HOMEPAGE / EXACT TARGET LANDING ===
    const tHome0 = Date.now();
    currentStageName = "homepage";
    currentActionId = "nav_home_1";
    const homeRes = await page.goto(homeUrl, { waitUntil: "domcontentloaded", timeout: 25000 });
    await waitUntilSettled(page, {
      isReady: () => stageGA4.length > 0 || stageMeta.length > 0 || stageGoogleAds.length > 0,
      minMs: 900,
      maxMs: 2600,
      quietMs: 650,
      getLastEventAt: () => lastAnalyticsEventAt,
    });
    timingMs.homepageMs = Date.now() - tHome0;

    const botCheck = await detectBotChallenge(page, homeRes ? homeRes.status() : 200);
    if (botCheck.blocked) {
      botBlocked = true;
      botBlockReason = botCheck.reason;
    }

    // Snapshot pre-consent hits BEFORE clicking cookie consent banner
    for (const e of stageGA4) e.consentPhase = "pre_accept";
    for (const e of stageMeta) e.consentPhase = "pre_accept";
    const preConsentGa4 = [...stageGA4];
    const preConsentMeta = [...stageMeta];
    const preConsentGa4Count = stageGA4.length;

    // Handle cookie consent banner if present so post-consent tags actually fire
    if (!botBlocked) {
      const tCmp0 = Date.now();
      const accepted = await tryAcceptConsent(page);
      if (accepted) {
        consentAccepted = accepted;
        // Wait for EVERY pre-consent GA4 property (not just the first one!) to emit a post-accept
        // update so a delayed 1.4s update on Property B is never falsely flagged as missing!
        const preConsentGa4Tids = [
          ...new Set(preConsentGa4.map((e) => e.tid).filter(Boolean)),
        ];
        await waitUntilSettled(page, {
          isReady: () => {
            const postGa4 = stageGA4.slice(preConsentGa4Count);
            if (preConsentGa4Tids.length > 0) {
              return preConsentGa4Tids.every((tid) =>
                postGa4.some((e) => e.tid === tid)
              );
            }
            return postGa4.length > 0 || stageMeta.length > preConsentMeta.length;
          },
          minMs: 900,
          maxMs: 3200,
          quietMs: 700,
          getLastEventAt: () => lastAnalyticsEventAt,
        });
        const postConsentGa4 = stageGA4.slice(preConsentGa4Count);
        for (const e of postConsentGa4) e.consentPhase = "post_accept";
        const consentEval = evaluateConsentCompliance({
          cmpAccepted: consentAccepted,
          preConsentGa4,
          preConsentMeta,
          postConsentGa4,
          pageUrl: page.url(),
        });
        allCritical.push(...consentEval.criticalBugs);
        allWarnings.push(...consentEval.warnings);
        propertyConsentStates = consentEval.propertyConsentStates || [];
      }
      timingMs.consentMs = Date.now() - tCmp0;
    }

    const dlHome = await readDataLayerEvents(page, 0);
    allGa4.push(...stageGA4);
    allMeta.push(...stageMeta);
    allTikTok.push(...stageTikTok);
    flushStageExtra();

    if (!botBlocked) {
      const homeAnalysis = analyzeStage({
        stage: "homepage",
        pageUrl: page.url(),
        ga4Events: stageGA4,
        metaEvents: stageMeta,
        gtmErrors: stageGtmErrors,
        collectorErrors: stageCollectorErrors,
        dataLayerEvents: dlHome.events,
        siteHasGA4: allGa4.some((e) => e.deliveryState !== "failed"),
        siteHasMeta: allMeta.some((e) => e.deliveryState !== "failed"),
      });
      allCritical.push(...homeAnalysis.criticalBugs);
      allWarnings.push(...homeAnalysis.warnings);
    }

    const siteCtx = botBlocked
      ? { siteType: "website", detectedPlatform: "Protected", collectionUrl: "", secondaryPageUrl: "" }
      : await inspectSiteContext(page);
    siteType = target.pinnedProductUrl || targetUrlIsProduct ? "ecommerce" : siteCtx.siteType;
    detectedPlatform = siteCtx.detectedPlatform;

    // Prefer store's pinned in-stock product URL (or exact product targetUrl), fallback to auto-discovery
    if (!botBlocked && targetUrlIsProduct && !target.pinnedProductUrl) {
      productUrl = page.url();
    } else if (!botBlocked && target.pinnedProductUrl) {
      try {
        const pinned = new URL(
          target.pinnedProductUrl.startsWith("http")
            ? target.pinnedProductUrl
            : `https://${domain}${target.pinnedProductUrl.startsWith("/") ? "" : "/"}${target.pinnedProductUrl}`
        );
        const cleanHost = pinned.hostname.replace(/^www\./i, "").toLowerCase();
        const cleanDomain = domain.replace(/^www\./i, "").toLowerCase();
        if (
          (pinned.protocol === "https:" || pinned.protocol === "http:") &&
          (cleanHost === cleanDomain || cleanHost.endsWith(`.${cleanDomain}`))
        ) {
          productUrl = appendPreviewParamIfNeeded(pinned.href, previewThemeId, domain);
        }
      } catch {
        // Invalid pinned URL -> fall back to auto-discovery
      }
    }
    let discoveredProductCandidates = [];
    if (!botBlocked && siteType === "ecommerce" && !productUrl) {
      discoveredProductCandidates = (await findRealProductUrls(page)).map((u) =>
        appendPreviewParamIfNeeded(u, previewThemeId, domain)
      );
      productUrl = discoveredProductCandidates[0] || "";
    }

    // 1-hop collection fallback for editorial ecommerce homepages (e.g. hero banner -> /collections/all or /shop)
    if (!botBlocked && siteType === "ecommerce" && !productUrl && siteCtx.collectionUrl) {
      try {
        const colUrl = appendPreviewParamIfNeeded(siteCtx.collectionUrl, previewThemeId, domain);
        await page.goto(colUrl, { waitUntil: "domcontentloaded", timeout: 20000 });
        await page.waitForTimeout(2500);
        const hopCandidates = (await findRealProductUrls(page)).map((u) =>
          appendPreviewParamIfNeeded(u, previewThemeId, domain)
        );
        if (hopCandidates.length > 0) {
          discoveredProductCandidates = hopCandidates;
          productUrl = hopCandidates[0];
        }
      } catch {
        // collection hop optional
      }
    }

    // === GENERAL / SAAS / LEAD-GEN WEBSITE PATH: MULTI-PAGE AUDIT ===
    if (!botBlocked && siteType === "website" && siteCtx.secondaryPageUrl) {
      secondaryPageUrl = appendPreviewParamIfNeeded(siteCtx.secondaryPageUrl, previewThemeId, domain);
      resetStageBuffers("secondary_page", "nav_secondary_1");
      try {
        const secRes = await page.goto(secondaryPageUrl, { waitUntil: "domcontentloaded", timeout: 20000 });
        if (!secRes || secRes.status() < 400) {
          await waitUntilSettled(page, {
            isReady: () => stageGA4.length > 0 || stageMeta.length > 0 || stageGoogleAds.length > 0,
            minMs: 700,
            maxMs: 2400,
            quietMs: 600,
            getLastEventAt: () => lastAnalyticsEventAt,
          });
          const dlSec = await readDataLayerEvents(page, 0);
          allGa4.push(...stageGA4);
          allMeta.push(...stageMeta);
          allTikTok.push(...stageTikTok);
          flushStageExtra();
          secondaryPageVerified = true;

          const secAnalysis = analyzeStage({
            stage: "secondary_page",
            pageUrl: page.url(),
            ga4Events: stageGA4,
            metaEvents: stageMeta,
            gtmErrors: stageGtmErrors,
            collectorErrors: stageCollectorErrors,
            dataLayerEvents: dlSec.events,
            siteHasGA4: allGa4.some((e) => e.deliveryState !== "failed"),
            siteHasMeta: allMeta.some((e) => e.deliveryState !== "failed"),
          });
          allCritical.push(...secAnalysis.criticalBugs);
          allWarnings.push(...secAnalysis.warnings);
        }
      } catch {
        // secondary page failed to load
      }
    }

    // === STAGE 2: ECOMMERCE PRODUCT PAGE ===
    if (!botBlocked && productUrl) {
      const tProd0 = Date.now();
      const alreadyOnProduct =
        targetUrlIsProduct &&
        page.url().replace(/#.*$/, "") === productUrl.replace(/#.*$/, "");

      let dlProd;
      let prodPageUrl;
      let prodSessionGa4;
      let prodSessionMeta;

      if (alreadyOnProduct) {
        productActionId = homeActionId;
        dlProd = dlHome;
        prodPageUrl = page.url();
        prodSessionGa4 = [...allGa4];
        prodSessionMeta = [...allMeta];
        const prodAnalysis = analyzeStage({
          stage: "product_page",
          pageUrl: prodPageUrl,
          ga4Events: prodSessionGa4,
          metaEvents: prodSessionMeta,
          gtmErrors: [],
          collectorErrors: [],
          dataLayerEvents: dlProd.events,
          siteHasGA4: allGa4.some((e) => e.deliveryState !== "failed"),
          siteHasMeta: allMeta.some((e) => e.deliveryState !== "failed"),
        });
        allCritical.push(...prodAnalysis.criticalBugs);
        allWarnings.push(...prodAnalysis.warnings);
      } else {
        productActionId = "nav_prod_1";
        resetStageBuffers("product_page", productActionId);

        const prodRes = await page.goto(productUrl, { waitUntil: "domcontentloaded", timeout: 25000 });
        if (target.pinnedProductUrl && prodRes && prodRes.status() >= 400) {
          // Pinned SKU returned 404/error -> auto-discover a live in-stock product instead
          await page.goto(homeUrl, { waitUntil: "domcontentloaded", timeout: 20000 });
          const fallbackUrl = appendPreviewParamIfNeeded(
            await findRealProductUrl(page),
            previewThemeId,
            domain
          );
          if (fallbackUrl) {
            productUrl = fallbackUrl;
            productActionId = "nav_prod_fallback";
            resetStageBuffers("product_page", productActionId);
            await page.goto(productUrl, { waitUntil: "domcontentloaded", timeout: 25000 });
          }
        }
        // Wait per active GA4/Meta destination for product-view events (`view_item` / `ViewContent`),
        // NOT just `page_view`, so a +2.2s delayed `view_item` is captured inside the product stage!
        const expectedProdGa4Ids = [
          ...new Set(allGa4.filter((e) => e.deliveryState !== "failed").map((e) => e.tid).filter(Boolean)),
        ];
        const expectedProdMetaIds = [
          ...new Set(allMeta.filter((e) => e.deliveryState !== "failed").map((e) => e.pixelId).filter(Boolean)),
        ];
        await waitUntilSettled(page, {
          isReady: () => {
            if (expectedProdGa4Ids.length === 0 && expectedProdMetaIds.length === 0) {
              return (
                stageGA4.some((e) => e.event === "view_item") ||
                stageMeta.some((e) => e.event === "ViewContent")
              );
            }
            const ga4Ready =
              expectedProdGa4Ids.length === 0 ||
              expectedProdGa4Ids.every((tid) =>
                stageGA4.some((e) => e.tid === tid && e.event === "view_item")
              );
            const metaReady =
              expectedProdMetaIds.length === 0 ||
              expectedProdMetaIds.every((pid) =>
                stageMeta.some((e) => e.pixelId === pid && e.event === "ViewContent")
              );
            return ga4Ready && metaReady;
          },
          minMs: 900,
          maxMs: 4200,
          quietMs: 700,
          getLastEventAt: () => lastAnalyticsEventAt,
        });

        dlProd = await readDataLayerEvents(page, 0);
        prodPageUrl = page.url();
        prodSessionGa4 = [...stageGA4];
        prodSessionMeta = [...stageMeta];
        allGa4.push(...stageGA4);
        allMeta.push(...stageMeta);
        allTikTok.push(...stageTikTok);
        flushStageExtra();

        const prodAnalysis = analyzeStage({
          stage: "product_page",
          pageUrl: prodPageUrl,
          ga4Events: stageGA4,
          metaEvents: stageMeta,
          gtmErrors: stageGtmErrors,
          collectorErrors: stageCollectorErrors,
          dataLayerEvents: dlProd.events,
          siteHasGA4: allGa4.some((e) => e.deliveryState !== "failed"),
          siteHasMeta: allMeta.some((e) => e.deliveryState !== "failed"),
        });
        allCritical.push(...prodAnalysis.criticalBugs);
        allWarnings.push(...prodAnalysis.warnings);
      }
      timingMs.productMs = Date.now() - tProd0;

      // === STAGE 3: VERIFIED ADD-TO-CART (Action-Scoped + Event-Driven Wakeup!) ===
      const tCart0 = Date.now();
      atcActionId = "act_cart_1";
      resetStageBuffers("add_to_cart", atcActionId);
      cartApiHitRef.hit = false;
      cartApiHitRef.url = "";
      cartApiHitRef.rejectedReason = "";
      cartApiHitRef.ambiguous = false;
      cartApiHitRef.ambiguousReason = "";
      cartApiHitRef.pendingChecks = [];

      let atc = await tryAddToCart(page, cartApiHitRef);

      // Automatic In-Stock SKU Fallback: if the hero product had no Add-to-Cart button (e.g. Coming Soon / Sold Out launch),
      // try Shopify `/products.json` first, then fall back to the 2nd ranked product candidate from the DOM!
      if (!atc.attempted && !target.pinnedProductUrl && !targetUrlIsProduct) {
        let altProductUrl = "";
        if (detectedPlatform === "Shopify") {
          altProductUrl = appendPreviewParamIfNeeded(
            await findShopifyInStockProductUrl(page, productUrl),
            previewThemeId,
            domain
          );
        }
        if (!altProductUrl || altProductUrl === productUrl) {
          altProductUrl =
            discoveredProductCandidates.find(
              (u) => u && u.replace(/#.*$/, "") !== productUrl.replace(/#.*$/, "")
            ) || "";
        }
        if (altProductUrl && altProductUrl !== productUrl) {
          productUrl = altProductUrl;
          productActionId = "nav_prod_2";
          resetStageBuffers("product_page", productActionId);
          await page.goto(productUrl, { waitUntil: "domcontentloaded", timeout: 25000 }).catch(() => {});
          await waitUntilSettled(page, {
            isReady: () =>
              stageGA4.some((e) => e.event === "view_item") ||
              stageMeta.some((e) => e.event === "ViewContent"),
            minMs: 800,
            maxMs: 3600,
            quietMs: 700,
            getLastEventAt: () => lastAnalyticsEventAt,
          });
          dlProd = await readDataLayerEvents(page, 0);
          prodPageUrl = page.url();
          prodSessionGa4.push(...stageGA4);
          prodSessionMeta.push(...stageMeta);
          allGa4.push(...stageGA4);
          allMeta.push(...stageMeta);
          allTikTok.push(...stageTikTok);
          flushStageExtra();

          atcActionId = "act_cart_2";
          resetStageBuffers("add_to_cart", atcActionId);
          cartApiHitRef.hit = false;
          cartApiHitRef.url = "";
          cartApiHitRef.rejectedReason = "";
          cartApiHitRef.ambiguous = false;
          cartApiHitRef.ambiguousReason = "";
          cartApiHitRef.pendingChecks = [];
          atc = await tryAddToCart(page, cartApiHitRef);
        }
      }

      atcConfirmed = atc.confirmed;
      atcMethod = atc.method;

      let dlAtcEvents = [];
      if (atc.attempted) {
        // Dual-Rule Evidence Observation Window anchored to `clickStartedAt`:
        // - Captures delayed GA4 batch hits up to 7,800ms after click (e.g. 6.8s delayed batch)
        // - Once all active destinations fire, holds open 4,500ms after the first cart hit to catch delayed duplicates (e.g. +4.0s duplicate!)
        // - Never sleeps blindly for 8.5s when a store is clean and fast
        const expectedGa4Ids = [...new Set(allGa4.filter((e) => e.deliveryState !== "failed").map((e) => e.tid).filter(Boolean))];
        const expectedMetaIds = [...new Set(allMeta.filter((e) => e.deliveryState !== "failed").map((e) => e.pixelId).filter(Boolean))];
        const clickAnchor = atc.clickStartedAt || Date.now();
        const MAX_CART_OBSERVATION_MS = 7800;
        const DUPLICATE_HOLD_AFTER_FIRST_HIT_MS = 4500;
        let firstCartBeaconAt = 0;
        let settledEarly = false;

        // If cart was explicitly rejected (e.g. GraphQL out of stock), don't waste 7.5s waiting for add_to_cart beacons!
        const effectiveMaxMs = atc.confirmed ? MAX_CART_OBSERVATION_MS : 1800;

        while (Date.now() - clickAnchor < effectiveMaxMs) {
          const cartGa4Hits = stageGA4.filter(
            (e) => e.event === "add_to_cart" && e.deliveryState !== "failed"
          );
          const cartMetaHits = stageMeta.filter(
            (e) => e.event === "AddToCart" && e.deliveryState !== "failed"
          );
          if (!firstCartBeaconAt && (cartGa4Hits.length > 0 || cartMetaHits.length > 0)) {
            const firstTs = Math.min(
              ...cartGa4Hits.map((e) => e.timestamp || Date.now()),
              ...cartMetaHits.map((e) => e.timestamp || Date.now())
            );
            firstCartBeaconAt = Number.isFinite(firstTs) ? firstTs : Date.now();
          }

          const allGa4AtcSeen =
            expectedGa4Ids.length === 0 ||
            expectedGa4Ids.every((tid) => cartGa4Hits.some((e) => e.tid === tid));
          const allMetaAtcSeen =
            expectedMetaIds.length === 0 ||
            expectedMetaIds.every((pid) => cartMetaHits.some((e) => e.pixelId === pid));
          const quietMs = Date.now() - lastAnalyticsEventAt;

          if (
            atc.confirmed &&
            allGa4AtcSeen &&
            allMetaAtcSeen &&
            firstCartBeaconAt > 0 &&
            Date.now() - firstCartBeaconAt >= DUPLICATE_HOLD_AFTER_FIRST_HIT_MS &&
            quietMs >= 500
          ) {
            settledEarly = true;
            break;
          }
          await page.waitForTimeout(150);
        }
        if (atc.confirmed && !settledEarly) {
          const stillMissingGa4 = expectedGa4Ids.some(
            (tid) => !stageGA4.some((e) => e.tid === tid && e.event === "add_to_cart" && e.deliveryState !== "failed")
          );
          const stillMissingMeta = expectedMetaIds.some(
            (pid) => !stageMeta.some((e) => e.pixelId === pid && e.event === "AddToCart" && e.deliveryState !== "failed")
          );
          if (stillMissingGa4 || stillMissingMeta) {
            observationWindowTruncated = true;
          }
        }

        const dlAtc = await readDataLayerEvents(page, dlProd.len);
        dlAtcEvents = dlAtc.events;
        // Retain any late product-page events (e.g. view_item / ViewContent) that landed during Stage 3
        const lateProdGa4 = stageGA4.map((e) =>
          e.event === "view_item" && productActionId
            ? { ...e, stage: "product_page", actionId: productActionId }
            : e
        );
        const lateProdMeta = stageMeta.map((e) =>
          e.event === "ViewContent" && productActionId
            ? { ...e, stage: "product_page", actionId: productActionId }
            : e
        );
        prodSessionGa4.push(...lateProdGa4);
        prodSessionMeta.push(...lateProdMeta);
        allGa4.push(...lateProdGa4);
        allMeta.push(...lateProdMeta);
        allTikTok.push(...stageTikTok);
        flushStageExtra();

        const atcAnalysis = analyzeStage({
          stage: "add_to_cart",
          pageUrl: page.url(),
          ga4Events: stageGA4,
          metaEvents: stageMeta,
          gtmErrors: stageGtmErrors,
          collectorErrors: stageCollectorErrors,
          dataLayerEvents: dlAtc.events,
          cartMutationConfirmed: atc.confirmed,
          siteHasGA4: allGa4.some((e) => e.deliveryState !== "failed"),
          siteHasMeta: allMeta.some((e) => e.deliveryState !== "failed"),
        });
        allCritical.push(...atcAnalysis.criticalBugs);
        allWarnings.push(...atcAnalysis.warnings);
      } else {
        // Even when no Add-to-Cart action was triggered, NEVER discard late product-page beacons
        // (e.g., GA4 view_item returning HTTP 204 at 4.7s while Stage 3 searched for a cart button)!
        const expectedProdGa4IdsLate = [
          ...new Set(allGa4.filter((e) => e.deliveryState !== "failed").map((e) => e.tid).filter(Boolean)),
        ];
        const expectedProdMetaIdsLate = [
          ...new Set(allMeta.filter((e) => e.deliveryState !== "failed").map((e) => e.pixelId).filter(Boolean)),
        ];
        const missingProdGa4 = expectedProdGa4IdsLate.some(
          (tid) =>
            !prodSessionGa4.some((e) => e.tid === tid && e.event === "view_item" && e.deliveryState !== "failed") &&
            !stageGA4.some((e) => e.tid === tid && e.event === "view_item" && e.deliveryState !== "failed")
        );
        const missingProdMeta = expectedProdMetaIdsLate.some(
          (pid) =>
            !prodSessionMeta.some((e) => e.pixelId === pid && e.event === "ViewContent" && e.deliveryState !== "failed") &&
            !stageMeta.some((e) => e.pixelId === pid && e.event === "ViewContent" && e.deliveryState !== "failed")
        );
        if (missingProdGa4 || missingProdMeta) {
          await waitUntilSettled(page, {
            isReady: () => {
              const gOk = expectedProdGa4IdsLate.every(
                (tid) =>
                  prodSessionGa4.some((e) => e.tid === tid && e.event === "view_item" && e.deliveryState !== "failed") ||
                  stageGA4.some((e) => e.tid === tid && e.event === "view_item" && e.deliveryState !== "failed")
              );
              const mOk = expectedProdMetaIdsLate.every(
                (pid) =>
                  prodSessionMeta.some((e) => e.pixelId === pid && e.event === "ViewContent" && e.deliveryState !== "failed") ||
                  stageMeta.some((e) => e.pixelId === pid && e.event === "ViewContent" && e.deliveryState !== "failed")
              );
              return gOk && mOk;
            },
            minMs: 300,
            maxMs: 1400,
            quietMs: 400,
            getLastEventAt: () => lastAnalyticsEventAt,
          });
        }
        const lateProdGa4 = stageGA4.map((e) =>
          e.event === "view_item" && productActionId
            ? { ...e, stage: "product_page", actionId: productActionId }
            : e
        );
        const lateProdMeta = stageMeta.map((e) =>
          e.event === "ViewContent" && productActionId
            ? { ...e, stage: "product_page", actionId: productActionId }
            : e
        );
        prodSessionGa4.push(...lateProdGa4);
        prodSessionMeta.push(...lateProdMeta);
        allGa4.push(...lateProdGa4);
        allMeta.push(...lateProdMeta);
        allTikTok.push(...stageTikTok);
        flushStageExtra();
      }
      timingMs.cartMs = Date.now() - tCart0;

      // === STAGE 4: CHECKOUT INITIATION (Strictly Requires Actual Checkout Load — NEVER Beacon Alone!) ===
      const tCo0 = Date.now();
      let checkoutGa4Events = [];
      let checkoutMetaEvents = [];
      let dlCheckoutEvents = [];
      let checkoutNavConfirmed = false;

      if (atc.confirmed) {
        checkoutActionId = "act_checkout_1";
        resetStageBuffers("checkout", checkoutActionId);
        const prevDlLen = await readDataLayerEvents(page, 0)
          .then((r) => r.len)
          .catch(() => 0);

        const checkout = await tryCheckoutInitiation(page);
        checkoutAttempted = Boolean(checkout.attempted);
        checkoutState =
          checkout.state ||
          (checkout.confirmed
            ? "verified"
            : checkout.gate
              ? "blocked"
              : checkout.attempted
                ? "attempted_not_reached"
                : "not_attempted");
        checkoutGate = checkout.gate || "";
        checkoutHttpStatus = typeof checkout.httpStatus === "number" ? checkout.httpStatus : null;
        if (!checkout.attempted) {
          checkoutMethod = checkout.method || "Not triggered";
        }
        if (checkout.attempted) {
          // Per-destination checkout observation window: catches delayed checkout hits up to +4.8s
          // (including +3.0s delayed begin_checkout / InitiateCheckout) AND holds 1.4s after first hit
          // to catch checkout duplicates once every active destination has responded!
          const expectedCoGa4Ids = [
            ...new Set(allGa4.filter((e) => e.deliveryState !== "failed").map((e) => e.tid).filter(Boolean)),
          ];
          const expectedCoMetaIds = [
            ...new Set(allMeta.filter((e) => e.deliveryState !== "failed").map((e) => e.pixelId).filter(Boolean)),
          ];
          const coObsStart = Date.now();
          const MAX_CO_OBS_MS = checkout.confirmed ? 4800 : 1200;
          const CO_DUP_HOLD_MS = 1400;
          let firstCoBeaconAt = 0;

          while (Date.now() - coObsStart < MAX_CO_OBS_MS) {
            const coGa4Hits = stageGA4.filter(
              (e) => e.event === "begin_checkout" && e.deliveryState !== "failed"
            );
            const coMetaHits = stageMeta.filter(
              (e) => e.event === "InitiateCheckout" && e.deliveryState !== "failed"
            );
            if (!firstCoBeaconAt && (coGa4Hits.length > 0 || coMetaHits.length > 0)) {
              const firstTs = Math.min(
                ...coGa4Hits.map((e) => e.timestamp || Date.now()),
                ...coMetaHits.map((e) => e.timestamp || Date.now())
              );
              firstCoBeaconAt = Number.isFinite(firstTs) ? firstTs : Date.now();
            }

            const allCoGa4Seen =
              expectedCoGa4Ids.length === 0 ||
              expectedCoGa4Ids.every((tid) => coGa4Hits.some((e) => e.tid === tid));
            const allCoMetaSeen =
              expectedCoMetaIds.length === 0 ||
              expectedCoMetaIds.every((pid) => coMetaHits.some((e) => e.pixelId === pid));
            const quietMs = Date.now() - lastAnalyticsEventAt;

            if (checkout.confirmed) {
              if (expectedCoGa4Ids.length === 0 && expectedCoMetaIds.length === 0) {
                if (Date.now() - coObsStart >= 900 && quietMs >= 600) break;
              } else if (
                allCoGa4Seen &&
                allCoMetaSeen &&
                firstCoBeaconAt > 0 &&
                Date.now() - firstCoBeaconAt >= CO_DUP_HOLD_MS &&
                quietMs >= 600
              ) {
                break;
              }
            } else if (Date.now() - coObsStart >= 500 && quietMs >= 500) {
              break;
            }
            await page.waitForTimeout(140);
          }
          const dlCo = await readDataLayerEvents(page, prevDlLen);
          dlCheckoutEvents = dlCo.events;
          checkoutGa4Events = [...stageGA4];
          checkoutMetaEvents = [...stageMeta];
          allGa4.push(...stageGA4);
          allMeta.push(...stageMeta);
          allTikTok.push(...stageTikTok);
          flushStageExtra();

          checkoutBeaconObserved =
            checkoutGa4Events.some((e) => e.event === "begin_checkout" && e.deliveryState !== "failed") ||
            checkoutMetaEvents.some((e) => e.event === "InitiateCheckout" && e.deliveryState !== "failed");

          // CRITICAL ACCURACY FIX: Require positive rendered checkout view;
          // a `begin_checkout` beacon fired on a prior page or unavailable/error page MUST NOT mark checkout as reached!
          checkoutNavConfirmed = Boolean(checkout.confirmed);
          checkoutConfirmed = checkoutNavConfirmed;
          checkoutUrl = checkout.confirmed ? checkout.url || page.url() : "";
          checkoutMethod = checkout.confirmed
            ? checkout.method
            : checkoutState === "failed" || checkoutState === "blocked" || checkoutState === "timed_out"
              ? checkout.method
              : checkoutBeaconObserved
                ? "Not reached (beacon fired without checkout navigation)"
                : checkout.method;

          // Still validate any checkout tags that fired (e.g. duplicate or invalid revenue on click)
          if (checkoutNavConfirmed || checkoutBeaconObserved) {
            const checkoutAnalysis = analyzeStage({
              stage: "checkout",
              pageUrl: checkoutUrl || page.url(),
              ga4Events: checkoutGa4Events,
              metaEvents: checkoutMetaEvents,
              gtmErrors: stageGtmErrors,
              collectorErrors: stageCollectorErrors,
              dataLayerEvents: dlCheckoutEvents,
              siteHasGA4: allGa4.some((e) => e.deliveryState !== "failed"),
              siteHasMeta: allMeta.some((e) => e.deliveryState !== "failed"),
            });
            allCritical.push(...checkoutAnalysis.criticalBugs);
            allWarnings.push(...checkoutAnalysis.warnings);
          }
        }
      }
      timingMs.checkoutMs = Date.now() - tCo0;

      // Full-funnel post-flush integrity check (per GA4 property + per Meta pixel!)
      const activeSiteGa4Ids = [
        ...new Set(allGa4.filter((e) => e.deliveryState !== "failed").map((e) => e.tid).filter(Boolean)),
      ];
      const activeSiteMetaIds = [
        ...new Set(allMeta.filter((e) => e.deliveryState !== "failed").map((e) => e.pixelId).filter(Boolean)),
      ];
      const funnelFindings = evaluateFunnelIntegrity({
        productUrl: prodPageUrl,
        allProductGa4Events: prodSessionGa4,
        allProductMetaEvents: prodSessionMeta,
        productDataLayerEvents: dlProd.events,
        atcDataLayerEvents: dlAtcEvents,
        cartMutationConfirmed: atc.confirmed,
        checkoutUrl,
        checkoutGa4Events,
        checkoutMetaEvents,
        checkoutDataLayerEvents: dlCheckoutEvents,
        checkoutNavConfirmed,
        siteHasGA4: activeSiteGa4Ids.length > 0,
        siteHasMeta: activeSiteMetaIds.length > 0,
        siteGa4Ids: activeSiteGa4Ids,
        siteMetaIds: activeSiteMetaIds,
        observationWindowTruncated,
      });
      for (const f of funnelFindings) {
        if (f.severity === "warning") {
          allWarnings.push(f);
        } else {
          allCritical.push(f);
        }
      }
    }
  } catch (err) {
    status = `ERROR: ${err.message.split("\n")[0].slice(0, 120)}`;
  } finally {
    await context.close();
  }

  // Deduplicate & group repeated defects by (code + pixelId) across stages
  const dedupCritical = deduplicateFindings(allCritical);
  const dedupWarnings = deduplicateFindings(allWarnings);
  // Only terminal HTTP 2xx responses count as accepted/verified collector hits (3xx-only or unresponded stay `attempted`)
  const isAcceptedHit = (e) => e && e.deliveryState === "endpoint_accepted";
  const acceptedGa4 = allGa4.filter(isAcceptedHit);
  const acceptedMeta = allMeta.filter(isAcceptedHit);
  const acceptedTikTok = allTikTok.filter(isAcceptedHit);
  const acceptedGoogleAds = allGoogleAds.filter(isAcceptedHit);
  const acceptedPinterest = allPinterest.filter(isAcceptedHit);
  const acceptedSnapchat = allSnapchat.filter(isAcceptedHit);
  const acceptedKlaviyo = allKlaviyo.filter(isAcceptedHit);
  const acceptedLinkedIn = allLinkedIn.filter(isAcceptedHit);
  const failedCollectorHitCount =
    allGa4.filter((e) => e.deliveryState === "failed").length +
    allMeta.filter((e) => e.deliveryState === "failed").length +
    allTikTok.filter((e) => e.deliveryState === "failed").length;

  const ga4Ids = [...new Set(allGa4.map((e) => e.tid).filter(Boolean))];
  const metaIds = [...new Set(allMeta.map((e) => e.pixelId).filter(Boolean))];
  const tiktokIds = [...new Set(allTikTok.map((e) => e.pixelId).filter(Boolean))];
  const googleAdsIds = [...new Set(allGoogleAds.map((e) => e.pixelId).filter(Boolean))];
  const pinterestIds = [...new Set(allPinterest.map((e) => e.pixelId).filter(Boolean))];
  const snapchatIds = [...new Set(allSnapchat.map((e) => e.pixelId).filter(Boolean))];
  const klaviyoIds = [...new Set(allKlaviyo.map((e) => e.pixelId).filter(Boolean))];
  const linkedinIds = [...new Set(allLinkedIn.map((e) => e.pixelId).filter(Boolean))];
  const capiStats = summarizeMetaEventIdCoverage(acceptedMeta);

  const eventMatrix = buildEventVerificationMatrix({
    siteType,
    ga4Events: allGa4,
    metaEvents: allMeta,
    ga4Ids,
    metaIds,
    homeActionId,
    productFound: Boolean(productUrl),
    productActionId,
    secondaryPageVerified,
    secondaryPageUrl,
    atcConfirmed,
    atcMethod,
    atcActionId,
    checkoutAttempted,
    checkoutState,
    checkoutConfirmed,
    checkoutBeaconObserved,
    checkoutHttpStatus,
    checkoutGate,
    checkoutMethod,
    checkoutActionId,
    consentAccepted,
    propertyConsentStates,
  });

  const extraSampleHits = [
    ...new Set([
      ...acceptedGoogleAds.map((e) => e.rawSample),
      ...acceptedTikTok.map((e) => e.rawSample),
      ...acceptedPinterest.map((e) => e.rawSample),
      ...acceptedSnapchat.map((e) => e.rawSample),
      ...acceptedKlaviyo.map((e) => e.rawSample),
      ...acceptedLinkedIn.map((e) => e.rawSample),
    ]),
  ].slice(0, 8);

  const formatHitWithStatus = (e) =>
    `${e.rawSample}${
      e.deliveryState === "failed"
        ? ` [FAILED: ${e.httpStatus ? `HTTP ${e.httpStatus}` : e.failureReason || "error"}]`
        : e.httpStatus
          ? ` [HTTP ${e.httpStatus}]`
          : ""
    }`;

  const result = {
    domain,
    targetUrl: homeUrl,
    isPreviewUrl,
    previewCoverageNote: isPreviewUrl
      ? "Shopify visitor preview links expire after 2 days and checkout access requires an authenticated merchant preview."
      : "",
    notes,
    status,
    scannedAt,
    siteType,
    detectedPlatform,
    botBlocked,
    botBlockReason,
    consentAccepted,
    propertyConsentStates,
    observationWindowTruncated,
    productFound: Boolean(productUrl),
    productUrl,
    secondaryPageUrl,
    secondaryPageVerified,
    atcConfirmed,
    atcMethod,
    checkoutAttempted,
    checkoutState,
    checkoutConfirmed,
    checkoutBeaconObserved,
    checkoutHttpStatus,
    checkoutGate,
    checkoutMethod,
    checkoutUrl,
    timingMs,
    metaEventIdCount: capiStats.metaEventIdCount,
    metaConversionEventCount: capiStats.metaConversionEventCount,
    ga4Ids,
    metaIds,
    tiktokIds,
    googleAdsIds,
    pinterestIds,
    snapchatIds,
    klaviyoIds,
    linkedinIds,
    ga4HitCount: acceptedGa4.length,
    metaHitCount: acceptedMeta.length,
    tiktokHitCount: acceptedTikTok.length,
    googleAdsHitCount: acceptedGoogleAds.length,
    pinterestHitCount: acceptedPinterest.length,
    snapchatHitCount: acceptedSnapchat.length,
    klaviyoHitCount: acceptedKlaviyo.length,
    linkedinHitCount: acceptedLinkedIn.length,
    failedCollectorHitCount,
    eventMatrix,
    criticalBugCount: dedupCritical.length,
    criticalBugs: dedupCritical,
    warnings: dedupWarnings,
    ga4SampleHits: [...new Set(allGa4.map(formatHitWithStatus))].slice(0, 6),
    metaSampleHits: [...new Set(allMeta.map(formatHitWithStatus))].slice(0, 6),
    extraSampleHits,
    proofImage: "",
  };

  timingMs.totalBrowserMs = Date.now() - scanStartedAt;

  if (status === "OK" && !skipProof && !SKIP_PROOF_CLI) {
    const tPng0 = Date.now();
    // Key every Proof PNG artifact by unique scanId (`notes`) so concurrent or repeat scans
    // for the same domain NEVER overwrite each other's image!
    const uniqueKey = String(notes || `${domain}_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`)
      .replace(/[^a-z0-9._-]/gi, "_")
      .slice(0, 96);
    const imgPath = path.join(SCREENSHOTS_DIR, `${uniqueKey}_proof.png`);
    await renderProofCard(browser, result, imgPath);
    timingMs.pngMs = Date.now() - tPng0;
    result.proofImage = imgPath;
  }

  return result;
}

export async function launchScannerBrowser() {
  const preferSystemChrome = process.env.PW_USE_SYSTEM_CHROME === "1";
  const baseArgs = [
    "--disable-blink-features=AutomationControlled",
    "--no-sandbox",
    "--disable-dev-shm-usage",
  ];
  if (preferSystemChrome) {
    try {
      return await chromium.launch({ channel: "chrome", headless: true, args: baseArgs });
    } catch {}
  }
  try {
    return await chromium.launch({ headless: true, args: baseArgs });
  } catch {
    return await chromium.launch({ channel: "chrome", headless: true, args: baseArgs });
  }
}

function csvEscape(val) {
  const s = String(val ?? "");
  return `"${s.replace(/"/g, '""')}"`;
}

async function main() {
  const targets = parseCsvTargets(TARGETS_CSV);
  if (targets.length === 0) {
    console.error(`No targets found in ${TARGETS_CSV}`);
    process.exit(1);
  }

  console.log(
    `\n[PixelWarden Scanner v2.1] Scanning ${targets.length} sites from ${TARGETS_CSV} (concurrency=${CONCURRENCY})...\n`
  );

  const browser = await launchScannerBrowser();

  const results = new Array(targets.length);
  let cursor = 0;
  let completed = 0;

  async function worker() {
    while (true) {
      const idx = cursor++;
      if (idx >= targets.length) break;
      const target = targets[idx];
      const res = await scanDomain(browser, target);
      results[idx] = res;
      completed++;
      const metaInfo = `[GA4:${res.ga4HitCount} Meta:${res.metaHitCount} ATC:${
        res.atcConfirmed ? "YES" : "no"
      }${res.consentAccepted ? " CMP:accepted" : ""}]`;
      const prefix = `[${String(completed).padStart(3)}/${targets.length}] → ${target.domain.padEnd(28)} `;
      if (res.criticalBugCount > 0) {
        console.log(
          `${prefix}${metaInfo} BUGS(${res.criticalBugCount}): ${res.criticalBugs
            .map((b) => `${b.stage}:${b.code}`)
            .join(", ")}`
        );
      } else if (res.status.startsWith("ERROR")) {
        console.log(`${prefix}${metaInfo} ${res.status}`);
      } else {
        console.log(`${prefix}${metaInfo} Clean`);
      }
    }
  }

  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, targets.length) }, () => worker()));

  await browser.close();

  const jsonPath = path.join(REPORTS_DIR, `${OUT_PREFIX}.json`);
  fs.writeFileSync(jsonPath, JSON.stringify(results, null, 2));

  const headers = [
    "domain",
    "status",
    "consent_accepted",
    "atc_confirmed",
    "critical_bug_count",
    "bug_codes",
    "bug_details",
    "warnings",
    "ga4_ids",
    "meta_ids",
    "product_url",
    "proof_image",
  ];
  const csvLines = [headers.join(",")];
  for (const r of results) {
    csvLines.push(
      [
        r.domain,
        r.status,
        r.consentAccepted,
        r.atcConfirmed,
        r.criticalBugCount,
        r.criticalBugs.map((b) => `${b.stage}:${b.code}`).join(" | "),
        r.criticalBugs.map((b) => b.detail).join(" | "),
        r.warnings.map((w) => w.code).join(" | "),
        r.ga4Ids.join(" "),
        r.metaIds.join(" "),
        r.productUrl,
        r.proofImage,
      ]
        .map(csvEscape)
        .join(",")
    );
  }
  const csvPath = path.join(REPORTS_DIR, `${OUT_PREFIX}.csv`);
  fs.writeFileSync(csvPath, csvLines.join("\n"));

  const buggy = results.filter((r) => r.criticalBugCount > 0);
  console.log(`\n=== v2.0 SCAN COMPLETE ===`);
  console.log(`Total scanned: ${results.length}`);
  console.log(`Confirmed ATC mutations: ${results.filter((r) => r.atcConfirmed).length}`);
  console.log(`Sites with confirmed live bugs: ${buggy.length}`);
  console.log(`CSV: ${csvPath}`);
  console.log(`JSON: ${jsonPath}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
