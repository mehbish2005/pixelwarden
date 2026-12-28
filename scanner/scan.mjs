import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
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
const CONCURRENCY = Math.max(1, Math.min(6, parseInt(concArg?.split("=")[1] || "1", 10) || 1));
const OUT_PREFIX = outArg ? outArg.split("=")[1] : "scan_results";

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
    let domain = parts[0];
    if (!domain) continue;
    domain = domain.replace(/^https?:\/\//i, "").replace(/\/.*$/, "").trim();
    const pinnedProductUrl = parts[2] || "";
    rows.push({ domain, notes: parts[1] || "", pinnedProductUrl });
  }
  return rows;
}

/**
 * Click common CMP cookie-consent Accept buttons across English, German, and EU banners
 * (OneTrust, Cookiebot, Usercentrics, Didomi, CookieYes, Borlabs, Complianz, Pandectes, Shopify, generic)
 */
async function tryAcceptConsent(page) {
  const selectors = [
    "#onetrust-accept-btn-handler",
    "#CybotCookiebotDialogBodyLevelButtonLevelOptinAllowAll",
    'button[data-testid="uc-accept-all-button"]',
    "#uc-btn-accept-banner",
    "#didomi-notice-agree-button",
    "button.cky-btn-accept",
    "button.cmplz-accept",
    'a[data-cookie-accept-all]',
    'a[data-testid="accept-all"]',
    'button[data-tid="banner-accept"]',
    ".cc-btn.cc-allow",
    "#shopify-pc__banner__btn-accept",
    'button:has-text("Accept All")',
    'button:has-text("Accept all")',
    'button:has-text("Allow all")',
    'button:has-text("Accept Cookies")',
    // German & EU CMP labels
    'button:has-text("Alle akzeptieren")',
    'button:has-text("Alle Cookies akzeptieren")',
    'button:has-text("Alle zulassen")',
    'button:has-text("Akzeptieren")',
    'button:has-text("Zustimmen")',
    'button:has-text("Einverstanden")',
    'button:has-text("Tout accepter")',
    'button:has-text("Alles accepteren")',
    'button:has-text("Aceptar todo")',
    'button:has-text("Accetta tutto")',
  ];

  for (const sel of selectors) {
    try {
      const btn = page.locator(sel).first();
      if (await btn.isVisible({ timeout: 550 })) {
        await btn.click({ timeout: 2000 });
        await page.waitForTimeout(2500);
        return sel;
      }
    } catch {
      // ignore selector miss
    }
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
async function findRealProductUrl(page) {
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

    if (scored[0]?.href) return scored[0].href;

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
              return u.href;
            }
          }
        }
      } catch {}
    }

    return "";
  });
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

  let clickedSelector = null;
  for (const sel of atcSelectors) {
    try {
      const btn = page.locator(sel).first();
      if (await btn.isVisible({ timeout: 750 })) {
        const text = ((await btn.textContent()) || "").trim();
        if (/sold out|out of stock|notify me|unavailable|select|ausverkauft|nicht verfügbar/i.test(text)) {
          continue;
        }
        await btn.scrollIntoViewIfNeeded().catch(() => {});
        await btn.click({ timeout: 4000 });
        clickedSelector = sel;
        break;
      }
    } catch {
      // try next selector
    }
  }

  // Final SPA fallback: visible clickable control whose exact text is "ADD" or "+ ADD"
  if (!clickedSelector) {
    for (const exactLabel of ["ADD", "Add", "+ ADD", "+ Add"]) {
      try {
        const el = page.locator(`button:text-is("${exactLabel}"), [role="button"]:text-is("${exactLabel}"), div:text-is("${exactLabel}")`).first();
        if (await el.isVisible({ timeout: 500 })) {
          const box = await el.boundingBox().catch(() => null);
          if (box && box.width >= 36 && box.height >= 20) {
            await el.scrollIntoViewIfNeeded().catch(() => {});
            await el.click({ timeout: 4000 });
            clickedSelector = `exact:${exactLabel}`;
            break;
          }
        }
      } catch {
        // try next
      }
    }
  }

  if (!clickedSelector) {
    return { attempted: false, confirmed: false, method: "" };
  }

  await page.waitForTimeout(4000);

  // Confirm cart mutation via network hit (/cart/add 200, GraphQL cartLinesAdd, wc-ajax) OR cart redirect OR visible checkout button in opened cart drawer
  const urlNow = page.url();
  const redirectedToCart = /\/cart(\b|\/|\?)|\/warenkorb(\b|\/|\?)/i.test(urlNow);
  let drawerOpened = false;
  if (!onCartApiHitRef.hit && !redirectedToCart) {
    try {
      const drawerCheckout = page.locator(
        'cart-drawer button[name="checkout"], [id*="CartDrawer" i] button[name="checkout"], [class*="cart-drawer" i] button[name="checkout"], [class*="cart-drawer" i] a[href*="/checkout"], [id*="cart-drawer" i] a[href*="/checkout"]'
      ).first();
      drawerOpened = await drawerCheckout.isVisible({ timeout: 450 }).catch(() => false);
    } catch {}
  }
  const confirmed = Boolean(onCartApiHitRef.hit || redirectedToCart || drawerOpened);

  return {
    attempted: true,
    confirmed,
    method: onCartApiHitRef.hit
      ? `network:${onCartApiHitRef.url}`
      : redirectedToCart
      ? "redirect:/cart"
      : drawerOpened
      ? "drawer:cart-opened"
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

  let clicked = false;
  for (const sel of checkoutSelectors) {
    try {
      const el = page.locator(sel).first();
      if (await el.isVisible({ timeout: 450 })) {
        const txt = ((await el.textContent()) || "").trim();
        if (/paypal|apple\s*pay|shop\s*pay|google\s*pay|klarna|afterpay/i.test(txt)) {
          continue;
        }
        await el.scrollIntoViewIfNeeded().catch(() => {});
        await el.click({ timeout: 4000 }).catch(() => {});
        clicked = true;
        break;
      }
    } catch {
      // try next selector
    }
  }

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
        if (await cEl.isVisible({ timeout: 350 })) {
          await cEl.click({ timeout: 2500 }).catch(() => {});
          await page.waitForTimeout(1200);
          break;
        }
      } catch {}
    }

    for (const sel of checkoutSelectors) {
      try {
        const el = page.locator(sel).first();
        if (await el.isVisible({ timeout: 400 })) {
          const txt = ((await el.textContent()) || "").trim();
          if (/paypal|apple\s*pay|shop\s*pay|google\s*pay|klarna|afterpay/i.test(txt)) {
            continue;
          }
          await el.click({ timeout: 4000 }).catch(() => {});
          clicked = true;
          break;
        }
      } catch {}
    }
  }

  if (!clicked && !/\/cart(\b|\/|\?)/i.test(page.url())) {
    try {
      const origin = new URL(page.url()).origin;
      await page.goto(`${origin}/cart`, { waitUntil: "domcontentloaded", timeout: 15000 });
      await page.waitForTimeout(1500);
      for (const sel of checkoutSelectors) {
        const el = page.locator(sel).first();
        if (await el.isVisible({ timeout: 450 })) {
          const txt = ((await el.textContent()) || "").trim();
          if (/paypal|apple\s*pay|shop\s*pay|google\s*pay|klarna|afterpay/i.test(txt)) {
            continue;
          }
          await el.click({ timeout: 4000 }).catch(() => {});
          clicked = true;
          break;
        }
      }
    } catch {
      // ignore if /cart unreachable
    }
  }

  const detectOtpOrLoginGate = async () => {
    try {
      const cur = page.url();
      if (/\/(?:login|signin|sign-in|account\/login|auth)\b/i.test(cur)) {
        return "otp_login_required";
      }
      const hasGate = await page.evaluate(() => {
        const modals = Array.from(
          document.querySelectorAll('[role="dialog"], .modal, [class*="modal" i], [class*="login" i], [class*="otp" i]')
        ).filter((el) => {
          const st = window.getComputedStyle(el);
          const rect = el.getBoundingClientRect();
          return st.display !== "none" && st.visibility !== "hidden" && rect.width > 120 && rect.height > 80;
        });
        for (const m of modals) {
          const txt = (m.innerText || "").replace(/\s+/g, " ");
          if (/login first|get otp|send otp|enter (?:your )?(?:mobile|phone)|sign in to (?:continue|checkout)|log in to (?:continue|checkout)/i.test(txt)) {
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
      gate,
      method: gate ? "OTP / Login gate reached" : "Not triggered",
      url: "",
    };
  }

  await page.waitForTimeout(3500);
  const currentUrl = page.url();
  const reachedCheckoutUrl = /\/checkouts?(\b|\/|\?)|\/order-summary(\b|\/|\?)/i.test(currentUrl);
  const gate = reachedCheckoutUrl ? "" : await detectOtpOrLoginGate();
  return {
    attempted: true,
    confirmed: reachedCheckoutUrl,
    gate,
    url: reachedCheckoutUrl ? currentUrl : "",
    method: reachedCheckoutUrl
      ? "route:/checkout"
      : gate
        ? "OTP / Login gate reached"
        : "clicked_button",
  };
}

async function renderProofCard(browser, result, outPath) {
  const page = await browser.newPage({ viewport: { width: 1100, height: 740 } });
  const esc = (s) =>
    String(s ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;");

  const bugRows = result.criticalBugs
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
    ...result.ga4SampleHits,
    ...result.metaSampleHits,
    ...(result.extraSampleHits || []),
  ]
    .slice(0, 10)
    .map((h) => `<li><code>${esc(h)}</code></li>`)
    .join("");

  const hasPixels =
    result.ga4HitCount > 0 ||
    result.metaHitCount > 0 ||
    result.tiktokHitCount > 0 ||
    (result.googleAdsHitCount || 0) > 0 ||
    (result.pinterestHitCount || 0) > 0 ||
    (result.snapchatHitCount || 0) > 0 ||
    (result.klaviyoHitCount || 0) > 0 ||
    (result.linkedinHitCount || 0) > 0 ||
    result.ga4Ids.length > 0 ||
    result.metaIds.length > 0 ||
    result.tiktokIds.length > 0;

  const isWebsiteMode = result.siteType === "website";
  const isVerifiedPass =
    !result.botBlocked &&
    result.criticalBugs.length === 0 &&
    hasPixels &&
    (isWebsiteMode
      ? Boolean(result.secondaryPageVerified)
      : Boolean(result.productFound) && Boolean(result.atcConfirmed));

  const statusBlock = result.botBlocked
    ? `<div class="warn-box">
        <span class="badge-warn">BOT / WAF PROTECTION DETECTED</span>
        <div class="detail-warn">${esc(result.botBlockReason || "Site returned an automated challenge wall.")} Verify live tags inside the PixelWarden Chrome Extension in your own browser session.</div>
       </div>`
    : result.criticalBugs.length > 0
      ? bugRows
      : isVerifiedPass
        ? `<div class="pass-box">
            <span class="badge-pass">VERIFIED PASS</span>
            <div class="detail-pass">${
              isWebsiteMode
                ? "0 critical tracking defects detected across homepage, consent banner, and verified secondary page navigation."
                : "0 critical GA4 or Meta Pixel defects detected across homepage, product page, consent banner, and verified Add-to-Cart mutation."
            }</div>
           </div>`
        : `<div class="warn-box">
            <span class="badge-warn">${hasPixels ? "PARTIAL CHECK · NOT FULLY TESTED" : "NOT TESTED · NO PIXELS OBSERVED"}</span>
            <div class="detail-warn">${
              hasPixels
                ? isWebsiteMode
                  ? "Tracking tags were observed on the homepage, but multi-page navigation could not be confirmed automatically."
                  : "Tracking tags were observed, but the full product page and Add-to-Cart funnel could not be verified automatically. PixelWarden does not issue a green Pass without confirmed cart coverage."
                : "No GA4, Meta, Google Ads, TikTok, LinkedIn, Pinterest, Snapchat, or Klaviyo tracking requests were observed during headless capture."
            }</div>
           </div>`;

  const html = `<!doctype html>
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
        GA4 IDs: ${esc(result.ga4Ids.join(", ") || "None")} &nbsp;|&nbsp;
        Meta Pixels: ${esc(result.metaIds.join(", ") || "None")} &nbsp;|&nbsp;
        Consent: ${esc(result.consentAccepted || "No banner")}<br/>
        ${
          isWebsiteMode
            ? `Secondary Page: ${esc(result.secondaryPageUrl || "None discovered")} &nbsp;|&nbsp; Verified: ${esc(result.secondaryPageVerified ? "Yes" : "No")} &nbsp;|&nbsp; Google Ads: ${esc((result.googleAdsIds || []).join(", ") || "None")} &nbsp;|&nbsp; LinkedIn: ${esc((result.linkedinIds || []).join(", ") || "None")}`
            : `Product URL: ${esc(result.productUrl || "None discovered")} &nbsp;|&nbsp; ATC Verified: ${esc(result.atcConfirmed ? "Yes" : "No")} &nbsp;|&nbsp; Checkout: ${esc(result.checkoutConfirmed ? "Yes" : result.checkoutGate === "otp_login_required" ? "OTP/Login Gate" : "No")} &nbsp;|&nbsp; CAPI event_id: ${esc(
                result.metaConversionEventCount > 0
                  ? `${result.metaEventIdCount}/${result.metaConversionEventCount} paired`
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

  await page.setContent(html, { waitUntil: "load" });
  await page.screenshot({ path: outPath, fullPage: true });
  await page.close();
}

async function scanDomain(browser, target) {
  const { domain, notes } = target;
  const homeUrl = `https://${domain}`;
  const scannedAt = new Date().toISOString();

  const context = await browser.newContext({
    userAgent:
      "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
    viewport: { width: 1440, height: 900 },
    locale: "en-US",
  });
  const page = await context.newPage();
  const dnsSafeCache = new Map();
  await context.route("**/*", async (route) => {
    const reqUrl = route.request().url();
    const ok = await checkScannerRouteSafety(reqUrl, dnsSafeCache);
    if (!ok) {
      await route.abort("blockedbyclient").catch(() => {});
      return;
    }
    await route.continue().catch(() => {});
  });

  let stageGA4 = [];
  let stageMeta = [];
  let stageTikTok = [];
  let stageGoogleAds = [];
  let stagePinterest = [];
  let stageSnapchat = [];
  let stageKlaviyo = [];
  let stageLinkedIn = [];
  let stageGtmErrors = [];
  const cartApiHitRef = { hit: false, url: "" };

  // Context-level listeners catch main frame, sandboxed iframes, AND Web Workers!
  context.on("request", (req) => {
    const url = req.url();
    const postData = req.postData() || "";
    const ga4 = parseGA4Request(url, postData);
    if (ga4.length) stageGA4.push(...ga4);
    const meta = parseMetaRequest(url, postData);
    if (meta) stageMeta.push(meta);
    const tt = parseTikTokRequest(url, postData);
    if (tt) stageTikTok.push(tt);
    const gads = parseGoogleAdsRequest(url, postData);
    if (gads) stageGoogleAds.push(gads);
    const pin = parsePinterestRequest(url, postData);
    if (pin) stagePinterest.push(pin);
    const snap = parseSnapchatRequest(url, postData);
    if (snap) stageSnapchat.push(snap);
    const klav = parseKlaviyoRequest(url, postData);
    if (klav) stageKlaviyo.push(klav);
    const li = parseLinkedInRequest(url, postData);
    if (li) stageLinkedIn.push(li);
  });

  context.on("response", (res) => {
    const url = res.url();
    const status = res.status();
    if (
      (url.includes("googletagmanager.com/gtm.js") ||
        url.includes("googletagmanager.com/gtag/js")) &&
      status >= 400
    ) {
      stageGtmErrors.push({ url, status });
    }
    const reqMethod = res.request().method();
    const isStaticAsset = /\.(?:svg|png|jpe?g|webp|gif|ico|css|js|woff2?|ttf)(?:\?|$)/i.test(url);
    let postBody = "";
    if (!isStaticAsset && (reqMethod === "POST" || reqMethod === "PUT")) {
      try {
        postBody = res.request().postData() || "";
      } catch {}
    }
    const isAnalyticsHost =
      /(?:google-analytics|googletagmanager|doubleclick|facebook\.com|facebook\.net|tiktok\.com|pinterest\.com|snapchat\.com|klaviyo\.com|linkedin\.com|clarity\.ms|reddit\.com|bat\.bing\.com|criteo\.com|taboola\.com|adroll\.com|a\.run\.app\/events|cloud\.run\/events)/i.test(
        url
      );
    const isCartApiUrl =
      !isStaticAsset &&
      !isAnalyticsHost &&
      (/\/cart\/add(\.js)?(\?|$)/i.test(url) ||
        /\/cart\/update(\.js)?(\?|$)/i.test(url) ||
        /wc-ajax=add_to_cart/i.test(url) ||
        /\/wp-json\/wc\/store\/.*cart\/add-item/i.test(url) ||
        /\/checkout\/cart\/add/i.test(url) ||
        /\/remote\/v1\/cart\/add/i.test(url) ||
        /\/api\/storefront\/carts/i.test(url) ||
        /\/api\/.*(?:cart|bag|basket).*(?:add|item|create|update)/i.test(url) ||
        /(?:graphql|gql).*(?:cartLinesAdd|createCart|cartCreate|addToCart|addItemToCart|addProductsToCart)/i.test(url));
    const isCartGraphqlBody =
      !isAnalyticsHost &&
      Boolean(postBody) &&
      /(?:graphql|gql|storefront|cart)/i.test(url) &&
      /\b(?:createCart|cartCreate|cartLinesAdd|addToCart|addItemToCart|addCartLines|addProductsToCart)\b/i.test(postBody);
    if (status >= 200 && status < 300 && (isCartApiUrl || isCartGraphqlBody)) {
      cartApiHitRef.hit = true;
      cartApiHitRef.url = url.slice(0, 120);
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
  const resetStageBuffers = () => {
    stageGA4 = [];
    stageMeta = [];
    stageTikTok = [];
    stageGoogleAds = [];
    stagePinterest = [];
    stageSnapchat = [];
    stageKlaviyo = [];
    stageLinkedIn = [];
    stageGtmErrors = [];
  };

  try {
    // === STAGE 1: HOMEPAGE ===
    const homeRes = await page.goto(homeUrl, { waitUntil: "domcontentloaded", timeout: 25000 });
    await page.waitForTimeout(3500);

    const botCheck = await detectBotChallenge(page, homeRes ? homeRes.status() : 200);
    if (botCheck.blocked) {
      botBlocked = true;
      botBlockReason = botCheck.reason;
    }

    // Snapshot pre-consent hits BEFORE clicking cookie consent banner
    const preConsentGa4 = [...stageGA4];
    const preConsentMeta = [...stageMeta];
    const preConsentGa4Count = stageGA4.length;

    // Handle cookie consent banner if present so post-consent tags actually fire
    if (!botBlocked) {
      const accepted = await tryAcceptConsent(page);
      if (accepted) {
        consentAccepted = accepted;
        await page.waitForTimeout(2000);
        const postConsentGa4 = stageGA4.slice(preConsentGa4Count);
        const consentEval = evaluateConsentCompliance({
          cmpAccepted: consentAccepted,
          preConsentGa4,
          preConsentMeta,
          postConsentGa4,
          pageUrl: page.url(),
        });
        allCritical.push(...consentEval.criticalBugs);
        allWarnings.push(...consentEval.warnings);
      }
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
        dataLayerEvents: dlHome.events,
        siteHasGA4: allGa4.length > 0,
        siteHasMeta: allMeta.length > 0,
      });
      allCritical.push(...homeAnalysis.criticalBugs);
      allWarnings.push(...homeAnalysis.warnings);
    }

    const siteCtx = botBlocked
      ? { siteType: "website", detectedPlatform: "Protected", collectionUrl: "", secondaryPageUrl: "" }
      : await inspectSiteContext(page);
    siteType = target.pinnedProductUrl ? "ecommerce" : siteCtx.siteType;
    detectedPlatform = siteCtx.detectedPlatform;

    // Prefer store's pinned in-stock product URL (validated strictly on same domain), fallback to auto-discovery
    if (!botBlocked && target.pinnedProductUrl) {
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
          productUrl = pinned.href;
        }
      } catch {
        // Invalid pinned URL -> fall back to auto-discovery
      }
    }
    if (!botBlocked && siteType === "ecommerce" && !productUrl) {
      productUrl = await findRealProductUrl(page);
    }

    // 1-hop collection fallback for editorial ecommerce homepages (e.g. hero banner -> /collections/all or /shop)
    if (!botBlocked && siteType === "ecommerce" && !productUrl && siteCtx.collectionUrl) {
      try {
        await page.goto(siteCtx.collectionUrl, { waitUntil: "domcontentloaded", timeout: 20000 });
        await page.waitForTimeout(2500);
        const hopProduct = await findRealProductUrl(page);
        if (hopProduct) productUrl = hopProduct;
      } catch {
        // collection hop optional
      }
    }

    // === GENERAL / SAAS / LEAD-GEN WEBSITE PATH: MULTI-PAGE AUDIT ===
    if (!botBlocked && siteType === "website" && siteCtx.secondaryPageUrl) {
      secondaryPageUrl = siteCtx.secondaryPageUrl;
      resetStageBuffers();
      try {
        const secRes = await page.goto(secondaryPageUrl, { waitUntil: "domcontentloaded", timeout: 20000 });
        if (!secRes || secRes.status() < 400) {
          await page.waitForTimeout(3500);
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
            dataLayerEvents: dlSec.events,
            siteHasGA4: allGa4.length > 0,
            siteHasMeta: allMeta.length > 0,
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
      resetStageBuffers();

      const prodRes = await page.goto(productUrl, { waitUntil: "domcontentloaded", timeout: 25000 });
      if (target.pinnedProductUrl && prodRes && prodRes.status() >= 400) {
        // Pinned SKU returned 404/error -> auto-discover a live in-stock product instead
        await page.goto(homeUrl, { waitUntil: "domcontentloaded", timeout: 20000 });
        const fallbackUrl = await findRealProductUrl(page);
        if (fallbackUrl) {
          productUrl = fallbackUrl;
          resetStageBuffers();
          await page.goto(productUrl, { waitUntil: "domcontentloaded", timeout: 25000 });
        }
      }
      await page.waitForTimeout(5500);

      const dlProd = await readDataLayerEvents(page, 0);
      const prodPageUrl = page.url();
      const prodSessionGa4 = [...stageGA4];
      const prodSessionMeta = [...stageMeta];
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
        dataLayerEvents: dlProd.events,
        siteHasGA4: allGa4.length > 0,
        siteHasMeta: allMeta.length > 0,
      });
      allCritical.push(...prodAnalysis.criticalBugs);
      allWarnings.push(...prodAnalysis.warnings);

      // === STAGE 3: VERIFIED ADD-TO-CART ===
      resetStageBuffers();
      cartApiHitRef.hit = false;
      cartApiHitRef.url = "";

      const atc = await tryAddToCart(page, cartApiHitRef);
      atcConfirmed = atc.confirmed;
      atcMethod = atc.method;

      let dlAtcEvents = [];
      if (atc.attempted) {
        // Wait an extra 2s so GA4 5s batch timers flush completely before evaluating
        await page.waitForTimeout(2000);
        const dlAtc = await readDataLayerEvents(page, dlProd.len);
        dlAtcEvents = dlAtc.events;
        prodSessionGa4.push(...stageGA4);
        prodSessionMeta.push(...stageMeta);
        allGa4.push(...stageGA4);
        allMeta.push(...stageMeta);
        allTikTok.push(...stageTikTok);
        flushStageExtra();

        const atcAnalysis = analyzeStage({
          stage: "add_to_cart",
          pageUrl: page.url(),
          ga4Events: stageGA4,
          metaEvents: stageMeta,
          gtmErrors: stageGtmErrors,
          dataLayerEvents: dlAtc.events,
          cartMutationConfirmed: atc.confirmed,
          siteHasGA4: allGa4.length > 0,
          siteHasMeta: allMeta.length > 0,
        });
        allCritical.push(...atcAnalysis.criticalBugs);
        allWarnings.push(...atcAnalysis.warnings);
      }

      // === STAGE 4: CHECKOUT INITIATION (Stops cleanly before payment inputs) ===
      let checkoutGa4Events = [];
      let checkoutMetaEvents = [];
      let dlCheckoutEvents = [];
      let checkoutNavConfirmed = false;

      if (atc.confirmed) {
        resetStageBuffers();
        const prevDlLen = await readDataLayerEvents(page, 0)
          .then((r) => r.len)
          .catch(() => 0);

        const checkout = await tryCheckoutInitiation(page);
        checkoutGate = checkout.gate || "";
        if (checkout.attempted) {
          const dlCo = await readDataLayerEvents(page, prevDlLen);
          dlCheckoutEvents = dlCo.events;
          checkoutGa4Events = [...stageGA4];
          checkoutMetaEvents = [...stageMeta];
          allGa4.push(...stageGA4);
          allMeta.push(...stageMeta);
          allTikTok.push(...stageTikTok);
          flushStageExtra();

          const hasCheckoutBeacon =
            checkoutGa4Events.some((e) => e.event === "begin_checkout") ||
            checkoutMetaEvents.some((e) => e.event === "InitiateCheckout");
          checkoutNavConfirmed = Boolean(checkout.confirmed || hasCheckoutBeacon);
          checkoutConfirmed = checkoutNavConfirmed;
          checkoutUrl = checkout.url || page.url();
          checkoutMethod = checkout.confirmed
            ? checkout.method
            : hasCheckoutBeacon
              ? "beacon:checkout_event"
              : checkout.method;

          if (checkoutNavConfirmed) {
            const checkoutAnalysis = analyzeStage({
              stage: "checkout",
              pageUrl: checkoutUrl,
              ga4Events: checkoutGa4Events,
              metaEvents: checkoutMetaEvents,
              gtmErrors: stageGtmErrors,
              dataLayerEvents: dlCheckoutEvents,
              siteHasGA4: allGa4.length > 0,
              siteHasMeta: allMeta.length > 0,
            });
            allCritical.push(...checkoutAnalysis.criticalBugs);
            allWarnings.push(...checkoutAnalysis.warnings);
          }
        }
      }

      // Full-funnel post-flush integrity check (eliminates GA4 5s batch-flush false positives)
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
        siteHasGA4: allGa4.length > 0,
        siteHasMeta: allMeta.length > 0,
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
  const ga4Ids = [...new Set(allGa4.map((e) => e.tid).filter(Boolean))];
  const metaIds = [...new Set(allMeta.map((e) => e.pixelId).filter(Boolean))];
  const tiktokIds = [...new Set(allTikTok.map((e) => e.pixelId).filter(Boolean))];
  const googleAdsIds = [...new Set(allGoogleAds.map((e) => e.pixelId).filter(Boolean))];
  const pinterestIds = [...new Set(allPinterest.map((e) => e.pixelId).filter(Boolean))];
  const snapchatIds = [...new Set(allSnapchat.map((e) => e.pixelId).filter(Boolean))];
  const klaviyoIds = [...new Set(allKlaviyo.map((e) => e.pixelId).filter(Boolean))];
  const linkedinIds = [...new Set(allLinkedIn.map((e) => e.pixelId).filter(Boolean))];
  const capiStats = summarizeMetaEventIdCoverage(allMeta);
  const extraSampleHits = [
    ...new Set([
      ...allGoogleAds.map((e) => e.rawSample),
      ...allTikTok.map((e) => e.rawSample),
      ...allPinterest.map((e) => e.rawSample),
      ...allSnapchat.map((e) => e.rawSample),
      ...allKlaviyo.map((e) => e.rawSample),
      ...allLinkedIn.map((e) => e.rawSample),
    ]),
  ].slice(0, 8);

  const result = {
    domain,
    notes,
    status,
    scannedAt,
    siteType,
    detectedPlatform,
    botBlocked,
    botBlockReason,
    consentAccepted,
    productFound: Boolean(productUrl),
    productUrl,
    secondaryPageUrl,
    secondaryPageVerified,
    atcConfirmed,
    atcMethod,
    checkoutConfirmed,
    checkoutGate,
    checkoutMethod,
    checkoutUrl,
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
    ga4HitCount: allGa4.length,
    metaHitCount: allMeta.length,
    tiktokHitCount: allTikTok.length,
    googleAdsHitCount: allGoogleAds.length,
    pinterestHitCount: allPinterest.length,
    snapchatHitCount: allSnapchat.length,
    klaviyoHitCount: allKlaviyo.length,
    linkedinHitCount: allLinkedIn.length,
    criticalBugCount: dedupCritical.length,
    criticalBugs: dedupCritical,
    warnings: dedupWarnings,
    ga4SampleHits: [...new Set(allGa4.map((e) => e.rawSample))].slice(0, 6),
    metaSampleHits: [...new Set(allMeta.map((e) => e.rawSample))].slice(0, 6),
    extraSampleHits,
    proofImage: "",
  };

  if (status === "OK") {
    const imgPath = path.join(
      SCREENSHOTS_DIR,
      `${domain.replace(/[^a-z0-9.-]/gi, "_")}_proof.png`
    );
    await renderProofCard(browser, result, imgPath);
    result.proofImage = imgPath;
  }

  return result;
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

  let browser;
  try {
    browser = await chromium.launch({
      headless: true,
      args: ["--disable-blink-features=AutomationControlled", "--no-sandbox"],
    });
  } catch {
    browser = await chromium.launch({
      channel: "chrome",
      headless: true,
      args: ["--disable-blink-features=AutomationControlled", "--no-sandbox"],
    });
  }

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

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
