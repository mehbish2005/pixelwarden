import type { TelemetryBug, ScanRecord } from "./types";

export interface BugPlaybookGuide {
  code: string;
  slug: string;
  title: string;
  severity: "critical" | "warning";
  category: "Meta Pixel" | "GA4" | "DataLayer" | "Consent Mode";
  shortImpact: string;
  whyItCostsMoney: string;
  fixSteps: string[];
  codeSnippet: string;
}

export const BUG_PLAYBOOK: BugPlaybookGuide[] = [
  {
    code: "META_DUPLICATE_ADDTOCART",
    slug: "meta-duplicate-add-to-cart",
    title: "Duplicate Meta Pixel AddToCart Events (Un-deduplicated)",
    severity: "critical",
    category: "Meta Pixel",
    shortImpact:
      "Every cart click reports 2x AddToCart signals to Meta Ads Manager without matching event_id deduplication, distorting ROAS and mis-training Advantage+ bidding.",
    whyItCostsMoney:
      "When both the native Shopify Facebook & Instagram channel and a legacy theme snippet (or GTM tag) fire AddToCart with different event_ids, Meta double-counts upper-funnel intent and allocates spend toward low-converting impressions.",
    fixSteps: [
      "Open Shopify Admin > Settings > Customer events and audit all active Meta / Facebook App and Custom Pixels.",
      "Search your active theme (theme.liquid and cart drawer snippets) for hardcoded fbq('track', 'AddToCart') calls left over from older installs.",
      "If using Google Tag Manager alongside the Shopify Meta channel, remove the browser AddToCart tag or pass identical event_id values for CAPI deduplication.",
      "Re-run a PixelWarden live audit to verify exactly 1 AddToCart network request fires per cart mutation.",
    ],
    codeSnippet: `// Deduplicated Meta Pixel call when paired with CAPI
fbq('track', 'AddToCart', {
  content_ids: [variantId],
  content_type: 'product',
  value: 48.00,
  currency: 'USD'
}, {
  eventID: window.__pwEventId // Must match server CAPI event_id
});`,
  },
  {
    code: "META_DUPLICATE_PAGEVIEW",
    slug: "meta-duplicate-pageview",
    title: "Duplicate Meta Pixel PageView on Single Page Load",
    severity: "critical",
    category: "Meta Pixel",
    shortImpact:
      "Meta Pixel fires multiple PageView hits on the same URL without deduplication, inflating retargeting audience sizes and lowering Event Match Quality.",
    whyItCostsMoney:
      "Inflated PageView counts artificially suppress landing-page conversion rates inside Ads Manager and inject noisy duplicate hits into Custom Audiences.",
    fixSteps: [
      "Inspect Network requests filtered by facebook.com/tr and verify whether two different Pixel IDs or two initializations of the same ID exist.",
      "Remove any hardcoded Meta base snippet inside layout/theme.liquid if Shopify's official Facebook & Instagram sales channel is connected.",
      "In GTM, ensure the Meta base tag fires once per page on Initialization, not on both All Pages and History Change.",
    ],
    codeSnippet: `// Ensure only ONE Meta Pixel owner initializes PageView
// Remove duplicate theme.liquid fbq('init', 'PIXEL_ID') if using Shopify Customer Events`,
  },
  {
    code: "META_DUPLICATE_VIEWCONTENT",
    slug: "meta-duplicate-viewcontent",
    title: "Duplicate Meta Pixel ViewContent on Product Pages",
    severity: "critical",
    category: "Meta Pixel",
    shortImpact:
      "Product pages send duplicate ViewContent events on load, corrupting Dynamic Product Ads (DPA) catalog engagement signals.",
    whyItCostsMoney:
      "Catalog retargeting campaigns optimize around ViewContent-to-Purchase ratios. Double-firing ViewContent makes high-performing SKUs look half as efficient.",
    fixSteps: [
      "Check Shopify Customer Events alongside third-party pixel apps (Elevar, Stape, Omega, Trackify) to ensure only one fires ViewContent.",
      "Audit variant-change event listeners so initial page load does not trigger both an initial ViewContent and a variant-select ViewContent.",
    ],
    codeSnippet: `// Shopify Web Pixel (Customer Events) single-source subscription
analytics.subscribe("product_viewed", (event) => {
  fbq("track", "ViewContent", {
    content_ids: [event.data.productVariant.id],
    value: event.data.productVariant.price.amount,
    currency: event.data.productVariant.price.currencyCode,
  }, { eventID: event.id });
});`,
  },
  {
    code: "DATALAYER_ADD_TO_CART_DROPPED",
    slug: "datalayer-add-to-cart-dropped",
    title: "DataLayer add_to_cart Pushed, Zero GA4 Network Hit Fired",
    severity: "critical",
    category: "DataLayer",
    shortImpact:
      "The storefront pushes an add_to_cart event into window.dataLayer, but GTM fails to dispatch the corresponding GA4 collect request.",
    whyItCostsMoney:
      "GA4 funnel exploration and Google Ads remarketing audiences silently drop to zero cart events after a theme update, CMP change, or GTM trigger mismatch—leaving media buyers flying blind.",
    fixSteps: [
      "Verify the exact event string in window.dataLayer (e.g. add_to_cart vs addToCart) matches your GTM Custom Event trigger character-for-character.",
      "Check the GA4 Event tag's Consent Settings inside GTM: ensure analytics_storage is granted after clicking Accept on your cookie banner.",
      "Confirm the GA4 Configuration / Google Tag initializes before the add_to_cart Custom Event fires.",
    ],
    codeSnippet: `// Verified GA4 ecommerce push format
window.dataLayer = window.dataLayer || [];
window.dataLayer.push({ ecommerce: null });
window.dataLayer.push({
  event: "add_to_cart",
  ecommerce: {
    currency: "USD",
    value: 34.00,
    items: [{ item_id: "SKU-104", item_name: "Starter Kit", price: 34.00, quantity: 1 }]
  }
});`,
  },
  {
    code: "GA4_DUPLICATE_PAGEVIEW",
    slug: "ga4-duplicate-pageview",
    title: "Duplicate GA4 page_view Events on Product Pages",
    severity: "critical",
    category: "GA4",
    shortImpact:
      "GA4 records two page_view hits for the same product URL on a single load, artificially slashing reported ecommerce conversion rate and bounce rate.",
    whyItCostsMoney:
      "CRO and paid-media teams rely on PDP session conversion rate to decide which landing pages scale. Duplicate page_views cut apparent conversion rate in half.",
    fixSteps: [
      "Check whether GA4 is installed in BOTH Shopify's Google & YouTube app AND Google Tag Manager.",
      "If using GTM, disable 'Page changes based on browser history events' under Enhanced Measurement if your theme mutates ?variant= query strings on load.",
      "Remove legacy hardcoded gtag('config', 'G-XXXX') scripts from theme.liquid.",
    ],
    codeSnippet: `// In GTM Google Tag config settings, prevent duplicate manual page_view firing
// Parameter: send_page_view = true (ONLY on primary Google Tag, remove duplicate GA4 page_view tag)`,
  },
  {
    code: "GA4_ADD_TO_CART_NOT_FIRING",
    slug: "ga4-add-to-cart-not-firing",
    title: "Browser GA4 add_to_cart Not Observed (Verify sGTM / Cart Trigger)",
    severity: "warning",
    category: "GA4",
    shortImpact:
      "Clicking Add to Cart confirmed a cart mutation, but no browser-side GA4 add_to_cart network call was observed. Confirm whether server-side GTM handles this event or if the browser cart trigger dropped.",
    whyItCostsMoney:
      "If server-side GTM is not compensating for the missing browser event, GA4 funnel attribution and Google Ads audiences miss high-intent cart activity.",
    fixSteps: [
      "Check GA4 DebugView or your server-side GTM container to verify whether add_to_cart is delivered purely server-side or suppressed by anti-bot rules.",
      "If browser tracking is expected, confirm your cart drawer does not bypass Shopify Customer Events product_added_to_cart and re-run PixelWarden to verify.",
    ],
    codeSnippet: `// Shopify Customer Events listener for GA4 add_to_cart
analytics.subscribe("product_added_to_cart", (event) => {
  const line = event.data.cartLine;
  gtag("event", "add_to_cart", {
    currency: line.cost.totalAmount.currencyCode,
    value: Number(line.cost.totalAmount.amount),
    items: [{ item_id: line.merchandise.id, item_name: line.merchandise.product.title, quantity: line.quantity }]
  });
});`,
  },
  {
    code: "META_ADD_TO_CART_NOT_FIRING",
    slug: "meta-add-to-cart-not-firing",
    title: "Browser Meta AddToCart Not Observed (Verify CAPI / Theme Trigger)",
    severity: "warning",
    category: "Meta Pixel",
    shortImpact:
      "A verified cart mutation completed while Meta Pixel was active on the page, but no browser-side Meta AddToCart hit was observed. External browser audits cannot see server-side CAPI or anti-bot suppressed requests.",
    whyItCostsMoney:
      "Even when server-side CAPI runs, missing browser AddToCart breaks dual browser+CAPI deduplication and can weaken Event Match Quality if the storefront trigger silently broke.",
    fixSteps: [
      "Check Meta Events Manager (Test Events) to confirm whether server-side CAPI is still delivering AddToCart or if both browser and server events dropped.",
      "Verify whether anti-bot protection filtered headless traffic or whether a recent cart-drawer / Customer Events change removed the browser AddToCart trigger, then run a repeat check.",
    ],
    codeSnippet: `// Verify dual browser + CAPI deduplication on AddToCart
fbq("track", "AddToCart", {
  value: 49.00,
  currency: "USD",
  content_ids: ["SKU_123"],
  content_type: "product",
}, { eventID: sharedEventId });`,
  },
  {
    code: "META_MISSING_EVENT_ID",
    slug: "meta-missing-event-id",
    title: "Meta Pixel Firing Without event_id (CAPI Double-Counting Risk)",
    severity: "warning",
    category: "Meta Pixel",
    shortImpact:
      "Browser Meta Pixel conversion events fired with an empty eid (event_id) parameter. If Meta Conversions API (CAPI) is active, Meta cannot deduplicate browser and server conversions.",
    whyItCostsMoney:
      "Without identical eventID values shared between browser fbq() calls and server CAPI payloads, Meta counts the same conversion twice—overstating ROAS and skewing Advantage+ bidding.",
    fixSteps: [
      "Generate one shared deterministic or UUID event_id on the storefront (e.g. pw_<checkoutToken>_<stage>) before firing both browser fbq(..., { eventID }) and server CAPI.",
      "Pass the exact eventID option as the 4th argument to fbq('track', ...) or map Event ID cleanly in Google Tag Manager / Stape.",
      "Confirm inside Meta Events Manager > Test Events that every incoming conversion shows a single Deduplicated pair rather than two standalone events.",
    ],
    codeSnippet: `// Shared browser + server CAPI event_id deduplication pattern
const sharedEventId = "atc_" + Date.now() + "_" + variantId;
fbq("track", "AddToCart", {
  value: 58.00,
  currency: "USD",
  content_ids: [variantId],
  content_type: "product",
}, { eventID: sharedEventId });
// Send exact same sharedEventId in server CAPI event_id field`,
  },
  {
    code: "DATALAYER_BEGIN_CHECKOUT_DROPPED",
    slug: "datalayer-begin-checkout-dropped",
    title: "DataLayer begin_checkout Pushed, Zero GA4 Checkout Hit Fired",
    severity: "critical",
    category: "DataLayer",
    shortImpact:
      "Checkout initiation pushed a begin_checkout event into window.dataLayer, but GA4 failed to dispatch a network beacon before transitioning to checkout.",
    whyItCostsMoney:
      "When begin_checkout silently drops on Shopify or WooCommerce checkout transitions, funnel drop-off analytics turn blind and cart-to-checkout abandonment optimization breaks.",
    fixSteps: [
      "Ensure the GTM GA4 begin_checkout tag fires cleanly with beacon transport (transport_type: 'beacon') so navigation to /checkouts does not abort the request.",
      "On Shopify Checkout Extensibility, migrate legacy checkout.liquid snippets to Settings > Customer events subscribing to checkout_started.",
      "Re-run PixelWarden to confirm Checkout Initiation and begin_checkout delivery together.",
    ],
    codeSnippet: `// Shopify Customer Events subscription for GA4 begin_checkout
analytics.subscribe("checkout_started", (event) => {
  const co = event.data.checkout;
  gtag("event", "begin_checkout", {
    currency: co.currencyCode,
    value: Number(co.totalPrice.amount),
    transport_type: "beacon",
  });
});`,
  },
  {
    code: "SHOPIFY_PURCHASE_TRACKING_MISMATCH",
    slug: "shopify-purchase-tracking-mismatch",
    title: "Shopify Checkout Extensibility Purchase Events Missing vs. Real Orders",
    severity: "critical",
    category: "GA4",
    shortImpact:
      "Placed Shopify orders are missing matching client/pixel purchase events due to Checkout Extensibility sandbox isolation, consent blocks, or dead Additional Scripts.",
    whyItCostsMoney:
      "Shopify deprecated legacy Additional Scripts on Thank You pages. Stores that fail to migrate Purchase tags to Customer Events silently lose 15%–100% of ad conversion reporting overnight.",
    fixSteps: [
      "Open Shopify Admin > Settings > Customer events and verify your GA4 Google & YouTube app and Meta channel are active on checkout_completed.",
      "Remove deprecated thank-you Additional Scripts that throw errors or double-fire alongside Customer Events.",
      "Connect PixelWarden Purchase Reconciliation (orders/create webhook + checkout_completed listener) in Dashboard to compare real orders against verified pixel fires daily.",
    ],
    codeSnippet: `// Shopify Customer Events checkout_completed handler (zero-PII safe)
analytics.subscribe("checkout_completed", (event) => {
  const co = event.data.checkout;
  gtag("event", "purchase", {
    transaction_id: co.order?.id?.split("/").pop(),
    value: Number(co.totalPrice?.amount || 0),
    currency: co.currencyCode,
  });
});`,
  },
];

export function enrichBugWithPlaybook(bug: TelemetryBug): TelemetryBug {
  const exact = BUG_PLAYBOOK.find((g) => g.code === bug.code);
  if (exact) {
    return {
      ...bug,
      severity: bug.severity || exact.severity,
      plainEnglishImpact: exact.shortImpact,
      fixSteps: exact.fixSteps,
    };
  }
  if (bug.code.includes("META") && bug.code.includes("INVALID_REVENUE")) {
    const isConversion =
      bug.code.includes("ADDTOCART") ||
      bug.code.includes("INITIATECHECKOUT") ||
      bug.code.includes("PURCHASE");
    return {
      ...bug,
      severity: bug.severity || (isConversion ? "critical" : "warning"),
      plainEnglishImpact: isConversion
        ? "Meta Pixel sent an AddToCart or Purchase event missing a valid numeric value or ISO currency code, breaking ROAS reporting in Ads Manager."
        : "Meta Pixel sent a ViewContent event without a positive numeric value or ISO currency code. Fixing this improves dynamic catalog optimization.",
      fixSteps: [
        "Verify cd[value] is passed as a positive float (e.g. 42.00, not '$42.00' or 0) and cd[currency] is a 3-letter ISO code (e.g. USD).",
        "Check your storefront pixel / GTM variable mapping for productVariant.price.amount.",
      ],
    };
  }
  if (bug.code === "META_DUPLICATE_INITIATECHECKOUT" || bug.code === "GA4_DUPLICATE_BEGIN_CHECKOUT") {
    return {
      ...bug,
      severity: bug.severity || "critical",
      plainEnglishImpact:
        "Checkout initiation fired multiple duplicate events without identical deduplication IDs, inflating checkout funnel step counts across Meta Ads Manager or GA4.",
      fixSteps: [
        "Verify that both Shopify Customer Events and GTM are not firing checkout events simultaneously on the checkout button click and /checkouts page load.",
        "Dedup Meta InitiateCheckout by sharing identical eventID between browser and CAPI, then click Retest & Verify Fix.",
      ],
    };
  }
  if (bug.code === "COLLECTOR_HTTP_ERROR") {
    return {
      ...bug,
      severity: "critical",
      plainEnglishImpact:
        "Your browser emitted tracking beacons, but the receiving analytics/server-GTM collector endpoint returned an HTTP 4xx/5xx error (e.g. 502 Bad Gateway). Events were dropped before reaching GA4 or Meta.",
      fixSteps: [
        "Open your first-party server-side GTM (sGTM / Stape / Cloud Run) hosting logs and inspect why the collector endpoint returned an HTTP error.",
        "Verify DNS CNAME records, SSL certificates, and container billing/quota on your tagging server.",
        "Confirm the collector responds with HTTP 200/204 in DevTools Network or sGTM Preview, then re-run PixelWarden.",
      ],
    };
  }
  if (bug.code === "GA4_CONSENT_AD_SIGNALS_DENIED") {
    return {
      ...bug,
      severity: "critical",
      plainEnglishImpact:
        "After cookie consent was accepted, GA4 granted storage but kept Consent Mode v2 advertising signals (ad_user_data and/or ad_personalization) denied — blocking Google Ads remarketing audiences and conversion modeling.",
      fixSteps: [
        "Update your CMP Consent Mode v2 integration to grant all four required parameters on Accept All: ad_storage, analytics_storage, ad_user_data, and ad_personalization.",
        "Verify in Google Tag Assistant that the outbound gcd parameter flips all four letters to granted (r/t/v) after clicking Accept.",
        "Click Retest & Verify Fix to confirm full Consent Mode v2 compliance.",
      ],
    };
  }
  if (bug.code === "GA4_CONSENT_NO_POST_ACCEPT_UPDATE") {
    return {
      ...bug,
      severity: "critical",
      plainEnglishImpact:
        "GA4 fired a cookieless denied ping before consent, but zero updated GA4 hits fired after clicking Accept All — leaving session attribution and conversions unmeasured after opt-in.",
      fixSteps: [
        "Confirm your CMP calls gtag('consent', 'update', { ad_storage: 'granted', analytics_storage: 'granted', ad_user_data: 'granted', ad_personalization: 'granted' }) immediately on acceptance.",
        "Verify your GTM container triggers a consent-update event or allows GA4 tags to dispatch updated hits post-acceptance.",
        "Test in Tag Assistant and re-run PixelWarden to confirm granted post-accept hits arrive.",
      ],
    };
  }
  if (bug.code === "EXPECTED_GA4_PIXEL_MISSING") {
    return {
      ...bug,
      severity: bug.severity || "critical",
      plainEnglishImpact:
        "Your store's configured baseline GA4 Measurement ID fired zero hits during the browser sweep—meaning Google Analytics 4 is completely dark after a recent theme, GTM, or consent update.",
      fixSteps: [
        "Verify your GTM container or native Google & YouTube channel app is still installed and published in Shopify Admin.",
        "Confirm your cookie consent banner grants analytics_storage after acceptance and does not suppress gtag / GTM execution.",
        "Click Retest & Verify Fix after republishing to generate a Verified Resolved receipt.",
      ],
    };
  }
  if (bug.code === "EXPECTED_META_PIXEL_MISSING") {
    return {
      ...bug,
      severity: bug.severity || "critical",
      plainEnglishImpact:
        "Your store's expected Meta Pixel ID fired zero browser hits—cutting off Meta Ads retargeting audiences and browser event_id deduplication signals.",
      fixSteps: [
        "Inspect Shopify Admin > Settings > Customer events and the Meta Sales Channel to verify the expected Pixel ID is still connected and active.",
        "Check whether a recent theme update or CMP banner blocked fbevents.js from loading.",
        "Click Retest & Verify Fix after restoring the pixel to verify recovery.",
      ],
    };
  }
  if (bug.code === "UNEXPECTED_PIXEL_DETECTED") {
    return {
      ...bug,
      severity: bug.severity || "warning",
      plainEnglishImpact:
        "An unexpected tracking ID fired outside your store's configured baseline—often caused by leftover legacy agency scripts, cloned theme snippets, or third-party apps.",
      fixSteps: [
        "Identify whether this tracking ID belongs to an active marketing channel or a retired agency/app integration.",
        "If legitimate, add it to your Store Expected Baseline in the Dashboard; if obsolete, remove it from theme.liquid or GTM.",
      ],
    };
  }
  if (bug.code.includes("GA4") && bug.code.includes("INVALID_REVENUE")) {
    const isConversion =
      bug.code.includes("ADD_TO_CART") ||
      bug.code.includes("BEGIN_CHECKOUT") ||
      bug.code.includes("PURCHASE");
    return {
      ...bug,
      severity: bug.severity || (isConversion ? "critical" : "warning"),
      plainEnglishImpact: isConversion
        ? "GA4 dispatched an ecommerce conversion hit with a missing, zero, or non-numeric epn.value / ISO currency code—breaking GA4 revenue reporting and Google Ads value-based bidding."
        : "GA4 dispatched a view_item hit without a positive numeric value or 3-letter ISO currency code.",
      fixSteps: [
        "Verify GA4 ecommerce parameters pass numeric value (e.g. 42.00, never NaN or currency-prefixed strings like '$42.00') and a valid 3-letter ISO currency code (e.g. USD, INR).",
        "Inspect your GTM GA4 Event tag or Customer Events dataLayer mapping for ecommerce.value and ecommerce.currency.",
      ],
    };
  }
  if (bug.code === "GA4_DUPLICATE_ADD_TO_CART") {
    return {
      ...bug,
      severity: bug.severity || "critical",
      plainEnglishImpact:
        "A single Add-to-Cart action fired multiple GA4 add_to_cart network hits, doubling reported cart volume and distorting GA4 funnel conversion rates.",
      fixSteps: [
        "Check whether both a native platform integration (e.g. Google & YouTube app) and a custom GTM add_to_cart tag are firing on the same cart action.",
        "Ensure cart drawer AJAX listeners do not fire duplicate dataLayer.push({ event: 'add_to_cart' }) calls on a single click.",
      ],
    };
  }
  if (bug.code === "GTM_CONTAINER_HTTP_ERROR") {
    return {
      ...bug,
      severity: bug.severity || "critical",
      plainEnglishImpact:
        "Google Tag Manager returned an HTTP 4xx/5xx error when loading gtm.js, preventing all GTM-managed analytics and ad tags from running on the page.",
      fixSteps: [
        "Confirm the GTM container ID (GTM-XXXXXXX) embedded in your site header has been published at least once in Google Tag Manager.",
        "If using a custom server-side tagging domain, verify the DNS CNAME and SSL certificate for your first-party GTM endpoint.",
      ],
    };
  }
  if (bug.code === "DATALAYER_VIEW_ITEM_DROPPED") {
    return {
      ...bug,
      severity: bug.severity || "critical",
      plainEnglishImpact:
        "The product page pushed view_item into window.dataLayer while GA4 was active, yet zero GA4 view_item network hit left the browser—breaking product-level funnel analytics.",
      fixSteps: [
        "Check your GTM Custom Event trigger name and confirm it matches the exact view_item event key pushed to window.dataLayer.",
        "Verify your GA4 Event tag's Consent Mode settings allow firing once analytics_storage is granted.",
      ],
    };
  }
  if (bug.code === "CONSENT_PRE_ACCEPT_META_FIRED") {
    return {
      ...bug,
      severity: bug.severity || "critical",
      plainEnglishImpact:
        "Meta Pixel dispatched tracking requests before the shopper accepted the cookie consent banner. In EEA/UK jurisdictions, pre-consent ad pixel firing creates GDPR compliance risk and signals broken CMP tag gating.",
      fixSteps: [
        "Block fbevents.js and Meta Pixel triggers in GTM or Shopify Customer Privacy until marketing consent is explicitly granted.",
        "If using Shopify Customer Events, verify the Meta Sales Channel respects Customer Privacy marketing consent rules for EEA/UK regions.",
        "Re-run a live audit and confirm zero facebook.com/tr requests fire prior to clicking Accept.",
      ],
    };
  }
  if (bug.code === "CONSENT_PRE_ACCEPT_GA4_GRANTED") {
    return {
      ...bug,
      severity: bug.severity || "warning",
      plainEnglishImpact:
        "GA4 sent pre-consent hits with ad_storage or analytics_storage already set to granted before the cookie banner was accepted, indicating Consent Mode v2 defaults are not set to denied prior to consent.",
      fixSteps: [
        "Set Consent Mode v2 default state to denied (ad_storage, analytics_storage, ad_user_data, ad_personalization) before gtag/GTM loads.",
        "Ensure your CMP fires gtag('consent', 'update', ...) only after explicit user acceptance.",
      ],
    };
  }
  if (bug.code === "GA4_CONSENT_STUCK_DENIED") {
    return {
      ...bug,
      severity: bug.severity || "critical",
      plainEnglishImpact:
        "Even after clicking Accept on the cookie consent banner, outbound GA4 hits stayed stuck in denied Consent Mode v2 state (ad_storage & analytics_storage remained denied). Google Analytics and Google Ads lose attributed conversions and remarketing audiences.",
      fixSteps: [
        "Verify your CMP (Cookiebot, Usercentrics, OneTrust, Pandectes, Shopify Privacy) actually triggers gtag('consent', 'update', { ad_storage: 'granted', analytics_storage: 'granted', ad_user_data: 'granted', ad_personalization: 'granted' }) upon Accept.",
        "Inspect the gcd parameter on /g/collect after accepting cookies: storage tokens should flip from denied (p/q/m) to granted (r/t/v).",
        "Click Retest & Verify Fix after updating your CMP/GTM consent trigger.",
      ],
    };
  }
  if (bug.code === "GA4_MISSING_CONSENT_MODE_V2") {
    return {
      ...bug,
      severity: bug.severity || "warning",
      plainEnglishImpact:
        "GA4 hits were sent without Google Consent Mode v2 (gcd) parameters. For EEA/UK ad traffic, missing Consent Mode v2 can restrict Google Ads remarketing and conversion modeling.",
      fixSteps: [
        "Configure your CMP (OneTrust, Cookiebot, Pandectes, Shopify Privacy) or GTM Consent Initialization tag to emit default Consent Mode v2 states (ad_storage, analytics_storage, ad_user_data, ad_personalization).",
        "Re-run a live audit and confirm the gcd parameter appears on outbound GA4 /g/collect requests.",
      ],
    };
  }
  if (bug.code.includes("MISSING_CONTENT_IDS")) {
    return {
      ...bug,
      severity: bug.severity || "warning",
      plainEnglishImpact:
        "Meta catalog events without content_ids cannot match products to your Dynamic Product Ads (DPA) catalog for retargeting.",
      fixSteps: [
        "Pass content_ids (product or variant SKU array) and content_type='product' inside your Meta Pixel ViewContent and AddToCart payloads.",
        "Confirm the IDs match your Meta Commerce Manager product catalog feed.",
      ],
    };
  }
  return {
    ...bug,
    severity: bug.severity || "critical",
    plainEnglishImpact:
      "Broken tracking telemetry prevents ad platforms and GA4 from measuring true shopper intent, degrading campaign optimization and attribution accuracy.",
    fixSteps: [
      "Inspect the exact network request stage listed above inside Chrome DevTools or your tag manager.",
      "Audit overlapping theme snippets, GTM containers, and Consent Mode v2 storage states.",
      "Re-run a PixelWarden live audit after publishing your fix to confirm clean telemetry.",
    ],
  };
}

export type BugRiskCategory =
  | "Revenue-Breaking"
  | "Data Inflation"
  | "Funnel Drop"
  | "Tag Failure"
  | "Baseline Drift"
  | "Advisory";

export interface BugPresentation {
  title: string;
  riskCategory: BugRiskCategory;
  expectedBehavior: string;
  observedBehavior: string;
  playbookSlug: string | null;
  impact: string;
  fixSteps: string[];
}

export function formatStageLabel(stage: string): string {
  const map: Record<string, string> = {
    homepage: "Homepage",
    product_page: "Product Page",
    secondary_page: "Secondary Page",
    add_to_cart: "Add to Cart",
    checkout_initiation: "Checkout Initiation",
    checkout: "Checkout",
    baseline_drift: "Expected Baseline",
    all: "Site-Wide",
  };
  const key = (stage || "").trim().toLowerCase();
  if (map[key]) return map[key];
  return key
    .split(/[_\s-]+/)
    .filter(Boolean)
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
    .join(" ");
}

function humanizeCodeFallback(code: string): string {
  return (code || "TRACKING_ISSUE")
    .split("_")
    .filter(Boolean)
    .map((token) => {
      if (token === "GA4" || token === "GTM" || token === "ID" || token === "IDS" || token === "HTTP" || token === "V2") {
        return token;
      }
      if (token === "ADDTOCART") return "AddToCart";
      if (token === "VIEWCONTENT") return "ViewContent";
      if (token === "INITIATECHECKOUT") return "InitiateCheckout";
      if (token === "PAGEVIEW") return "PageView";
      if (token === "DATALAYER") return "DataLayer";
      return token.charAt(0) + token.slice(1).toLowerCase();
    })
    .join(" ");
}

export function getBugPresentation(bug: TelemetryBug): BugPresentation {
  const enriched = enrichBugWithPlaybook(bug);
  const playbookMatch = BUG_PLAYBOOK.find((g) => g.code === bug.code) || null;
  const code = (bug.code || "").toUpperCase();
  const observedBehavior = bug.detail;

  let title = playbookMatch?.title || humanizeCodeFallback(code);
  let riskCategory: BugRiskCategory =
    enriched.severity === "warning" ? "Advisory" : "Tag Failure";
  let expectedBehavior =
    "Each user action should emit exactly 1 valid, properly formatted telemetry hit matching your store's active tracking configuration.";

  if (code === "GTM_CONTAINER_HTTP_ERROR") {
    title = "Google Tag Manager container failed to load";
    riskCategory = "Tag Failure";
    expectedBehavior =
      "GTM container script (gtm.js) returns HTTP 200 OK so downstream tags can initialize.";
  } else if (code === "GA4_DUPLICATE_PAGEVIEW") {
    title = "GA4 fired duplicate page_view events on one page load";
    riskCategory = "Data Inflation";
    expectedBehavior =
      "Exactly 1 GA4 page_view hit per Measurement ID on a single page navigation.";
  } else if (code === "META_DUPLICATE_PAGEVIEW") {
    title = "Meta Pixel fired duplicate PageView events on one page load";
    riskCategory = "Data Inflation";
    expectedBehavior =
      "Exactly 1 Meta Pixel PageView hit per Pixel ID (or paired browser + CAPI hits sharing one event_id).";
  } else if (code === "META_DUPLICATE_VIEWCONTENT") {
    title = "Meta Pixel fired duplicate ViewContent events on the product page";
    riskCategory = "Data Inflation";
    expectedBehavior =
      "Exactly 1 Meta ViewContent hit per Pixel ID on initial product page load.";
  } else if (code === "META_DUPLICATE_ADDTOCART") {
    title = "Meta Pixel double-fired AddToCart on a single cart action";
    riskCategory = "Data Inflation";
    expectedBehavior =
      "Exactly 1 Meta AddToCart hit per Pixel ID per verified cart addition (with a shared event_id if paired with CAPI).";
  } else if (code === "META_DUPLICATE_INITIATECHECKOUT") {
    title = "Meta Pixel double-fired InitiateCheckout when starting checkout";
    riskCategory = "Data Inflation";
    expectedBehavior =
      "Exactly 1 Meta InitiateCheckout hit per Pixel ID when entering checkout.";
  } else if (code === "GA4_DUPLICATE_VIEW_ITEM") {
    title = "GA4 fired duplicate view_item events on the product page";
    riskCategory = "Data Inflation";
    expectedBehavior =
      "Exactly 1 GA4 view_item hit per Measurement ID when a product page loads.";
  } else if (code === "GA4_DUPLICATE_ADD_TO_CART") {
    title = "GA4 double-fired add_to_cart on a single cart action";
    riskCategory = "Data Inflation";
    expectedBehavior =
      "Exactly 1 GA4 add_to_cart hit per Measurement ID per verified cart addition.";
  } else if (code === "GA4_DUPLICATE_BEGIN_CHECKOUT") {
    title = "GA4 double-fired begin_checkout when starting checkout";
    riskCategory = "Data Inflation";
    expectedBehavior =
      "Exactly 1 GA4 begin_checkout hit per Measurement ID when checkout starts.";
  } else if (code === "META_ADDTOCART_INVALID_REVENUE") {
    title = "Meta AddToCart sent an invalid price or currency value";
    riskCategory = "Revenue-Breaking";
    expectedBehavior =
      "Meta AddToCart passes a positive numeric cd[value] (e.g. 49.00, never NaN or currency symbols) and a 3-letter ISO cd[currency] (e.g. USD, INR).";
  } else if (code === "META_INITIATECHECKOUT_INVALID_REVENUE") {
    title = "Meta InitiateCheckout sent an invalid checkout value or currency";
    riskCategory = "Revenue-Breaking";
    expectedBehavior =
      "Meta InitiateCheckout passes a positive numeric cd[value] and a valid 3-letter ISO cd[currency].";
  } else if (code === "META_VIEWCONTENT_INVALID_REVENUE") {
    title = "Meta ViewContent sent a missing or invalid product price";
    riskCategory = "Advisory";
    expectedBehavior =
      "Meta ViewContent includes a positive numeric cd[value] and a 3-letter ISO cd[currency] for catalog ROAS matching.";
  } else if (code === "GA4_ADD_TO_CART_INVALID_REVENUE") {
    title = "GA4 add_to_cart sent an invalid revenue value or currency";
    riskCategory = "Revenue-Breaking";
    expectedBehavior =
      "GA4 add_to_cart includes numeric epn.value > 0 and a 3-letter ISO currency code (cu / ep.currency).";
  } else if (code === "GA4_BEGIN_CHECKOUT_INVALID_REVENUE") {
    title = "GA4 begin_checkout sent an invalid checkout value or currency";
    riskCategory = "Revenue-Breaking";
    expectedBehavior =
      "GA4 begin_checkout includes numeric epn.value > 0 and a 3-letter ISO currency code.";
  } else if (code === "GA4_VIEW_ITEM_INVALID_REVENUE") {
    title = "GA4 view_item sent a missing or invalid product price";
    riskCategory = "Advisory";
    expectedBehavior =
      "GA4 view_item includes a positive numeric value and 3-letter ISO currency code.";
  } else if (code === "DATALAYER_VIEW_ITEM_DROPPED") {
    title = "Product view pushed to dataLayer, but zero GA4 hit fired";
    riskCategory = "Funnel Drop";
    expectedBehavior =
      "A dataLayer view_item push triggers a matching outbound GA4 /g/collect en=view_item request.";
  } else if (code === "DATALAYER_ADD_TO_CART_DROPPED") {
    title = "Add-to-cart pushed to dataLayer, but zero GA4 hit fired";
    riskCategory = "Funnel Drop";
    expectedBehavior =
      "A dataLayer add_to_cart push triggers a matching outbound GA4 /g/collect en=add_to_cart request.";
  } else if (code === "DATALAYER_BEGIN_CHECKOUT_DROPPED") {
    title = "Checkout start pushed to dataLayer, but zero GA4 hit fired";
    riskCategory = "Funnel Drop";
    expectedBehavior =
      "A dataLayer begin_checkout push dispatches a matching outbound GA4 en=begin_checkout beacon before redirect.";
  } else if (code === "EXPECTED_GA4_PIXEL_MISSING") {
    title = "Configured baseline GA4 tag did not fire during the audit";
    riskCategory = "Baseline Drift";
    expectedBehavior = `Expected GA4 Measurement ID${bug.pixelId ? ` (${bug.pixelId})` : ""} emits live collect hits on page load.`;
  } else if (code === "EXPECTED_META_PIXEL_MISSING") {
    title = "Configured baseline Meta Pixel did not fire during the audit";
    riskCategory = "Baseline Drift";
    expectedBehavior = `Expected Meta Pixel ID${bug.pixelId ? ` (${bug.pixelId})` : ""} emits live facebook.com/tr hits on page load.`;
  } else if (code === "UNEXPECTED_PIXEL_DETECTED") {
    title = "Unrecognized tracking ID fired outside your store baseline";
    riskCategory = "Advisory";
    expectedBehavior =
      "Only authorized Measurement / Pixel IDs listed in your store baseline should fire on the storefront.";
  } else if (code === "META_MISSING_EVENT_ID") {
    title = "Meta conversion event fired without an event_id for CAPI deduplication";
    riskCategory = "Advisory";
    expectedBehavior =
      "Browser Meta conversion hits include a non-empty eid (event_id) matching server CAPI payloads.";
  } else if (code.includes("MISSING_CONTENT_IDS")) {
    title = "Meta catalog event fired without product content_ids";
    riskCategory = "Advisory";
    expectedBehavior =
      "Meta ViewContent / AddToCart hits include cd[content_ids] matching your Meta Commerce catalog SKUs.";
  } else if (code === "CONSENT_PRE_ACCEPT_META_FIRED") {
    title = "Meta Pixel fired before cookie consent banner was accepted";
    riskCategory = "Tag Failure";
    expectedBehavior =
      "Zero facebook.com/tr requests fire while an unaccepted CMP cookie banner is displayed.";
  } else if (code === "CONSENT_PRE_ACCEPT_GA4_GRANTED") {
    title = "GA4 fired with granted storage state before cookie consent was accepted";
    riskCategory = "Advisory";
    expectedBehavior =
      "Consent Mode v2 defaults start in denied state (gcd tokens p/q/m) until the visitor accepts cookies.";
  } else if (code === "COLLECTOR_HTTP_ERROR") {
    title = "Analytics / server-GTM collector returned an HTTP error";
    riskCategory = "Tag Failure";
    expectedBehavior =
      "Every GA4, Meta, or first-party sGTM collector request returns HTTP 200 or 204 so events are accepted and forwarded.";
  } else if (code === "GA4_CONSENT_AD_SIGNALS_DENIED") {
    title = "GA4 Consent Mode v2 kept ad_user_data / ad_personalization denied after accept";
    riskCategory = "Revenue-Breaking";
    expectedBehavior =
      "Accepting cookies updates all 4 Consent Mode v2 signals (ad_storage, analytics_storage, ad_user_data, ad_personalization) to granted.";
  } else if (code === "GA4_CONSENT_NO_POST_ACCEPT_UPDATE") {
    title = "GA4 received zero post-accept update hits after cookie consent was accepted";
    riskCategory = "Funnel Drop";
    expectedBehavior =
      "Accepting the cookie banner sends an updated granted GA4 hit (gcd letters r/n/v) for every active GA4 property.";
  } else if (code === "GA4_CONSENT_STUCK_DENIED") {
    title = "GA4 Consent Mode v2 stayed stuck in denied state after accepting cookies";
    riskCategory = "Revenue-Breaking";
    expectedBehavior =
      "Accepting the cookie banner updates Consent Mode v2 so outbound GA4 gcd tokens flip to granted (r/t/v).";
  } else if (code === "GA4_MISSING_CONSENT_MODE_V2") {
    title = "GA4 requests are missing Google Consent Mode v2 (gcd) signals";
    riskCategory = "Advisory";
    expectedBehavior =
      "Outbound GA4 collect hits include the gcd parameter reflecting granted/denied consent states.";
  } else if (code === "GA4_ADD_TO_CART_NOT_FIRING") {
    title = "No browser GA4 add_to_cart hit observed after adding to cart";
    riskCategory = "Advisory";
    expectedBehavior =
      "Browser GA4 emits en=add_to_cart after a confirmed cart addition (unless intentionally handled purely server-side).";
  } else if (code === "META_ADD_TO_CART_NOT_FIRING") {
    title = "No browser Meta AddToCart hit observed after adding to cart";
    riskCategory = "Advisory";
    expectedBehavior =
      "Browser Meta Pixel emits ev=AddToCart after a confirmed cart addition (unless handled purely via server CAPI).";
  } else if (code === "GA4_BEGIN_CHECKOUT_NOT_FIRING") {
    title = "No browser GA4 begin_checkout hit observed when entering checkout";
    riskCategory = "Advisory";
    expectedBehavior =
      "Browser GA4 emits en=begin_checkout when the shopper transitions into checkout.";
  } else if (code === "META_BEGIN_CHECKOUT_NOT_FIRING" || code === "META_INITIATE_CHECKOUT_NOT_FIRING") {
    title = "No browser Meta InitiateCheckout hit observed when entering checkout";
    riskCategory = "Advisory";
    expectedBehavior =
      "Browser Meta Pixel emits ev=InitiateCheckout when the shopper transitions into checkout.";
  } else if (code === "SHOPIFY_PURCHASE_TRACKING_MISMATCH") {
    title = "Shopify orders are missing matching Purchase pixel events";
    riskCategory = "Revenue-Breaking";
    expectedBehavior =
      "Every completed Shopify order fires a matching checkout_completed purchase event with order ID, value, and currency.";
  }

  return {
    title,
    riskCategory,
    expectedBehavior,
    observedBehavior,
    playbookSlug: playbookMatch?.slug || null,
    impact: enriched.plainEnglishImpact || "",
    fixSteps: enriched.fixSteps || [],
  };
}

export function buildDevTicket(
  domain: string,
  bug: TelemetryBug,
  reportUrl?: string
): string {
  const presentation = getBugPresentation(bug);
  const lines: string[] = [
    `[PixelWarden Tracking Bug] ${presentation.title}`,
    `Store: ${domain}`,
    `Severity: ${(bug.severity || "critical").toUpperCase()} (${presentation.riskCategory})`,
    `Diagnostic Code: ${bug.code}`,
    ...(bug.pixelId ? [`Tag / Pixel ID: ${bug.pixelId}`] : []),
    `Funnel Stage: ${formatStageLabel(bug.stage)}${(bug.occurrences || 1) > 1 ? ` (observed ${bug.occurrences}x)` : ""}`,
    ...(bug.url ? [`URL Captured: ${bug.url}`] : []),
    "",
    `Expected: ${presentation.expectedBehavior}`,
    `Actually Observed: ${presentation.observedBehavior}`,
  ];

  if (presentation.impact) {
    lines.push("", `Why this matters: ${presentation.impact}`);
  }

  if (presentation.fixSteps.length > 0) {
    lines.push("", "Fix checklist:");
    presentation.fixSteps.forEach((step, idx) => {
      lines.push(`${idx + 1}. ${step}`);
    });
  }

  if (reportUrl) {
    lines.push("", `Full live telemetry report: ${reportUrl}`);
  }

  return lines.join("\n");
}

/**
 * Three anonymized, telemetry-accurate diagnostic samples derived from real Shopify scans
 * for the interactive homepage viewer & instant /report/sample-* links.
 */
export const SAMPLE_AUDITS: Record<string, ScanRecord> = {
  "sample-meta-dup": {
    id: "sample-meta-dup",
    store_id: null,
    user_id: null,
    domain: "wellness-dtc-sample.myshopify.com",
    status: "completed",
    bug_count: 2,
    summary: {
      ga4Ids: ["G-4W8K9R2M1P"],
      metaIds: ["729684632075757", "939660728663231"],
      tiktokIds: [],
      ga4HitCount: 4,
      metaHitCount: 14,
      tiktokHitCount: 0,
      productFound: true,
      atcConfirmed: true,
      atcMethod: "network:/cart/add.js (HTTP 200)",
      consentAccepted: "Implicit / No Blocking CMP",
      productUrl: "https://wellness-dtc-sample.myshopify.com/products/daily-greens-30pack",
      ga4SampleHits: [
        "www.google-analytics.com/g/collect?tid=G-4W8K9R2M1P&en=page_view",
        "www.google-analytics.com/g/collect?tid=G-4W8K9R2M1P&en=view_item&val=59.95&cu=USD",
        "www.google-analytics.com/g/collect?tid=G-4W8K9R2M1P&en=add_to_cart&val=59.95&cu=USD",
      ],
      metaSampleHits: [
        "facebook.com/tr?id=729684632075757&ev=PageView (x2 — missing matching event_id)",
        "facebook.com/tr?id=729684632075757&ev=ViewContent&cd[value]=59.95 (x2 — duplicate)",
        "facebook.com/tr?id=729684632075757&ev=AddToCart&cd[value]=59.95 (x2 — duplicate)",
      ],
      warnings: [],
      verdict: "fail",
    },
    bugs: [
      enrichBugWithPlaybook({
        code: "META_DUPLICATE_ADDTOCART",
        stage: "add_to_cart",
        pixelId: "729684632075757",
        severity: "critical",
        url: "https://wellness-dtc-sample.myshopify.com/products/daily-greens-30pack",
        detail:
          "Meta Pixel (729684632075757) fired AddToCart 2x on a single verified /cart/add.js mutation without matching event_id deduplication.",
      }),
      enrichBugWithPlaybook({
        code: "META_DUPLICATE_PAGEVIEW",
        stage: "product_page",
        pixelId: "939660728663231",
        severity: "critical",
        url: "https://wellness-dtc-sample.myshopify.com/products/daily-greens-30pack",
        detail:
          "Meta Pixel (939660728663231) fired PageView 2x for identical path without matching event_id deduplication.",
      }),
      enrichBugWithPlaybook({
        code: "META_DUPLICATE_VIEWCONTENT",
        stage: "product_page",
        pixelId: "729684632075757",
        severity: "warning",
        url: "https://wellness-dtc-sample.myshopify.com/products/daily-greens-30pack",
        detail:
          "Meta Pixel (729684632075757) fired ViewContent 2x on a single product_page load without matching event_id deduplication.",
      }),
    ],
    proof_png_url: null,
    error_message: null,
    created_at: "2026-12-12T08:15:00.000Z",
    completed_at: "2026-12-12T08:15:24.000Z",
  },
  "sample-datalayer-drop": {
    id: "sample-datalayer-drop",
    store_id: null,
    user_id: null,
    domain: "homegoods-sample.myshopify.com",
    status: "completed",
    bug_count: 1,
    summary: {
      ga4Ids: ["G-26FCHT0DMR"],
      metaIds: ["978220449921829"],
      tiktokIds: [],
      ga4HitCount: 4,
      metaHitCount: 4,
      tiktokHitCount: 0,
      productFound: true,
      atcConfirmed: true,
      atcMethod: "network:/cart/add.js (HTTP 200)",
      consentAccepted: ".cc-btn.cc-allow (Accepted)",
      productUrl: "https://homegoods-sample.myshopify.com/products/ceramic-diffuser-kit",
      ga4SampleHits: [
        "www.google-analytics.com/g/collect?tid=G-26FCHT0DMR&en=page_view",
        "www.google-analytics.com/g/collect?tid=G-26FCHT0DMR&en=view_item&val=44.00&cu=USD",
        "MISSING: en=add_to_cart (0 hits dispatched after dataLayer.push)",
      ],
      metaSampleHits: [
        "facebook.com/tr?id=978220449921829&ev=PageView&eid=sh-69c43341",
        "facebook.com/tr?id=978220449921829&ev=ViewContent&cd[value]=44.00&cu=USD",
        "facebook.com/tr?id=978220449921829&ev=AddToCart&cd[value]=44.00&cu=USD",
      ],
      warnings: [],
      verdict: "fail",
    },
    bugs: [
      enrichBugWithPlaybook({
        code: "DATALAYER_ADD_TO_CART_DROPPED",
        stage: "add_to_cart",
        url: "https://homegoods-sample.myshopify.com/products/ceramic-diffuser-kit",
        detail:
          'window.dataLayer pushed "add_to_cart" after verified cart mutation and accepted CMP consent, GA4 is active, but ZERO GA4 add_to_cart network request fired.',
      }),
    ],
    proof_png_url: null,
    error_message: null,
    created_at: "2026-12-12T08:12:00.000Z",
    completed_at: "2026-12-12T08:12:19.000Z",
  },
  "sample-ga4-dup": {
    id: "sample-ga4-dup",
    store_id: null,
    user_id: null,
    domain: "roastery-sample.myshopify.com",
    status: "completed",
    bug_count: 1,
    summary: {
      ga4Ids: ["G-EVQC29SQBF"],
      metaIds: ["991037644363346"],
      tiktokIds: [],
      ga4HitCount: 7,
      metaHitCount: 4,
      tiktokHitCount: 0,
      productFound: true,
      atcConfirmed: true,
      atcMethod: "network:/cart/add.js (HTTP 200)",
      consentAccepted: "Implicit / No Blocking CMP",
      productUrl: "https://roastery-sample.myshopify.com/products/single-origin-reserve",
      ga4SampleHits: [
        "analytics.google.com/g/collect?tid=G-EVQC29SQBF&en=page_view (Hit #1 — Shopify Google Channel)",
        "analytics.google.com/g/collect?tid=G-EVQC29SQBF&en=page_view (Hit #2 — GTM duplicate)",
        "analytics.google.com/g/collect?tid=G-EVQC29SQBF&en=view_item&val=31.00&cu=USD",
        "analytics.google.com/g/collect?tid=G-EVQC29SQBF&en=add_to_cart&val=31.00&cu=USD",
      ],
      metaSampleHits: [
        "facebook.com/tr?id=991037644363346&ev=PageView&eid=sh-5f61c117",
        "facebook.com/tr?id=991037644363346&ev=ViewContent&cd[value]=31.00&cu=USD",
        "facebook.com/tr?id=991037644363346&ev=AddToCart&cd[value]=31.00&cu=USD",
      ],
      warnings: [],
      verdict: "fail",
    },
    bugs: [
      enrichBugWithPlaybook({
        code: "GA4_DUPLICATE_PAGEVIEW",
        stage: "product_page",
        url: "https://roastery-sample.myshopify.com/products/single-origin-reserve",
        detail:
          "GA4 (G-EVQC29SQBF) fired page_view 2x for identical path on a single product_page load, inflating session counts and distorting conversion rate.",
      }),
    ],
    proof_png_url: null,
    error_message: null,
    created_at: "2026-12-12T08:05:00.000Z",
    completed_at: "2026-12-12T08:05:21.000Z",
  },
};
