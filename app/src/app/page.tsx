import Link from "next/link";
import { ArrowRight, ArrowUpRight, Plus } from "lucide-react";
import { Navbar } from "@/components/Navbar";
import { Footer } from "@/components/Footer";
import { HeroAuditStage } from "@/components/HeroAuditStage";
import { KineticFailureIndex } from "@/components/KineticFailureIndex";
import { VerificationPipelineShowcase } from "@/components/VerificationPipelineShowcase";
import { getCurrentUser, recordPartnerClick } from "@/lib/data";
import { PLAN_LIMITS, type PlanTier } from "@/lib/types";

const ECOSYSTEM_STACK = [
  "Shopify & Shopify Plus",
  "WooCommerce",
  "BigCommerce",
  "Magento",
  "Headless / Next.js",
  "GA4",
  "Meta Pixel",
  "First-Party GTM",
];

const PRICING_ORDER: PlanTier[] = ["free", "starter", "agency", "scale"];

const FAQS = [
  {
    q: "Which ecommerce platforms does PixelWarden support?",
    a: "PixelWarden is battle-tested first for Shopify & Shopify Plus (deep funnel automation across Homepage, Cookie Banners, pinned or auto-discovered Products, and /cart/add.js mutations) and also supports external telemetry inspection across WooCommerce, BigCommerce, Magento 2, Webflow, and custom headless storefronts. Every report explicitly discloses which funnel stages completed—we never label an incomplete check as a green Pass.",
  },
  {
    q: "How does PixelWarden catch broken pixels without installing an app or snippet in our theme?",
    a: "PixelWarden runs isolated headless Chromium browsers externally against your live public storefront URL—the exact same way a first-time shopper visits your store. We never ask for store Admin API tokens or inject monitoring JavaScript into your theme or checkout. That means zero milliseconds added to Core Web Vitals, zero risk of conflicting with your cart drawer, and—most importantly—if a broken theme push or GTM container crashes your storefront scripts completely, our external browser still catches the outage and alerts you immediately.",
  },
  {
    q: "What are the most common silent tracking bugs that destroy Meta Ads and GA4 ROAS?",
    a: "Across hundreds of live ecommerce audits, three failures cause 85%+ of wasted ad spend: (1) Duplicate Meta AddToCart events firing from both a native platform channel (like Shopify's Facebook app or a WooCommerce plugin) and an orphaned GTM or theme snippet without matching event_id deduplication—inflating reported cart events by 2x and mis-training Advantage+ bidding; (2) Silent dataLayer drops where window.dataLayer pushes add_to_cart after cookie consent acceptance, yet zero hits ever leave the browser to google-analytics.com/g/collect; and (3) Double GA4 page_view hits on product pages cutting reported PDP conversion rate in half.",
  },
  {
    q: "Does PixelWarden work with Checkout Extensibility, first-party GTM subdomains, and cookie consent banners?",
    a: "Yes. Because PixelWarden inspects live outbound browser network payloads rather than scraping static HTML source code, it verifies browser-side telemetry regardless of how your tags are orchestrated—including Shopify Customer Events, WooCommerce GTM4WP, first-party GTM CNAME subdomains (Stape/Elevar), and Meta browser event_id deduplication. During every sweep, our engine actively detects and clicks common consent banners (Pandectes, OneTrust, Cookiebot, Shopify Customer Privacy) and checks post-consent telemetry. Note: external browser checks validate browser-dispatched beacons and event_id pairing rather than internal server-to-server CAPI receipts.",
  },
  {
    q: "How do you eliminate false-positive alerts and inbox spam?",
    a: "False positives and noisy alerts destroy trust. First, PixelWarden separates ROAS-breaking Critical defects from lower-priority catalog advisories and never marks an unverified store as Pass. Second, you can configure each store's Expected GA4/Meta Baseline and pin a known in-stock Product URL so cart tests succeed reliably. Third, smart alert deduplication emails your team only when a new critical regression appears or recovers—never spamming identical alerts on every check.",
  },
  {
    q: "How do ecommerce agencies run PixelWarden across client stores and prove fixes?",
    a: "On the Agency ($99/mo founding rate · up to 15 stores · 12-hour checks + up to 250 daily retests) and Scale ($299/mo · up to 50 stores · 6-hour checks + up to 800 daily retests) plans, every client store lives in one Health Matrix with expected baselines, last/next scheduled check timestamps, and per-client alert routing. When a bug breaks, your developer gets exact captured requests and fix steps; once fixed, click 'Retest & Verify Fix' to generate a dated Before/After 'VERIFIED RESOLVED' Client Fix Receipt—plus 1-click Weekly Client Health Summaries for quiet weeks.",
  },
  {
    q: "Does automated scanning skew our GA4 traffic, create fake orders, or touch shopper PII?",
    a: "No. External browser sweeps stop cleanly after confirming cart mutation and initiating /checkout—never submitting payment forms or creating test orders (1 synthetic session per sweep, statistically negligible). If you want live Thank-You Purchase verification, signed-in stores can optionally enable our zero-PII Shopify Customer Events + orders/create Purchase Match listener in Dashboard, which stores strictly numeric order IDs, totals, and currency with zero shopper names, emails, or addresses.",
  },
];

const VERIFIED_AUDIT_OBSERVATIONS = [
  {
    segment: "Sports Nutrition Brand · Shopify Plus",
    defect: "3x Meta AddToCart + 2x GA4 page_view",
    badge: "OVER-REPORTED ROAS",
    finding:
      "Live external Chromium sweep confirmed both a theme script and channel app firing AddToCart concurrently without matching event_ids, alongside duplicate GA4 page_view hits.",
    impact:
      "Inflates Ads Manager cart reporting by 3x while cutting measured PDP conversion rate in half.",
  },
  {
    segment: "Specialty Food & Goods Store · Shopify",
    defect: "2x Meta AddToCart + GA4 revenue=0 + dataLayer drop",
    badge: "BROKEN ATTRIBUTION",
    finding:
      "Verified cart mutation triggered window.dataLayer add_to_cart pushes cleanly, while GA4 item payloads passed zero/empty value and duplicate Meta AddToCart beacons fired.",
    impact:
      "Blinds bidding optimization on real order value while feeding duplicated signals back to Meta.",
  },
  {
    segment: "DTC Sporting Equipment Brand · Shopify",
    defect: "4x Meta AddToCart + 2x GA4 page_view",
    badge: "QUADRUPLICATE FIRING",
    finding:
      "Four un-deduplicated Meta AddToCart beacons intercepted on a single live variant cart mutation alongside overlapping GA4 property page_view hits.",
    impact:
      "Triggers severe Advantage+ CPA distortion before any media buyer notices in weekly reports.",
  },
];

export default async function HomePage(props: {
  searchParams: Promise<{ ref?: string }>;
}) {
  const [user, params] = await Promise.all([
    getCurrentUser(),
    props.searchParams,
  ]);
  if (params?.ref && /^[a-z0-9_-]{3,24}$/i.test(params.ref)) {
    await recordPartnerClick(params.ref);
  }

  return (
    <div className="min-h-screen bg-[#0A0A0A] text-[#0A0A0A]">
      <Navbar user={user} theme="dark" />

      <main>
        {/* SECTION 1: HERO + INTERACTIVE LIVE MONITOR */}
        <section className="bg-[#0A0A0A] text-white">
          <div className="mx-auto max-w-[1280px] px-4 pb-16 pt-14 sm:px-8 sm:pt-20">
            <HeroAuditStage />
          </div>

          {/* Calm Compatibility Strip */}
          <div className="border-t border-[#1C1C1C] bg-[#0D0D0D]">
            <div className="mx-auto flex max-w-[1280px] flex-wrap items-center justify-between gap-x-8 gap-y-3 px-4 py-6 sm:px-8">
              <span className="text-[12.5px] font-medium text-[#666666]">
                Works out of the box with
              </span>
              <div className="flex flex-wrap items-center gap-x-7 gap-y-2 text-[13.5px] font-medium text-[#A3A3A3]">
                {ECOSYSTEM_STACK.map((item) => (
                  <span key={item} className="whitespace-nowrap">
                    {item}
                  </span>
                ))}
              </div>
            </div>
          </div>
        </section>

        {/* SECTION 2: TRACKING BUGS WE CATCH */}
        <section id="cases" className="scroll-mt-20 bg-white text-[#0A0A0A]">
          <div className="mx-auto max-w-[1280px] px-4 py-24 sm:px-8">
            <div className="mb-14 grid grid-cols-1 items-end gap-6 lg:grid-cols-12">
              <div className="lg:col-span-8">
                <p className="text-[13.5px] font-medium text-[#059669]">
                  What breaks on live stores
                </p>
                <h2 className="font-display mt-3 text-[36px] font-medium leading-[1.04] tracking-[-0.03em] text-[#0A0A0A] sm:text-[52px]">
                  The tracking bugs quietly draining ecommerce ad budgets.
                </h2>
              </div>
              <div className="lg:col-span-4 lg:text-right">
                <Link
                  href="/docs"
                  className="inline-flex items-center gap-1.5 text-[14px] font-medium text-[#0A0A0A] underline decoration-[#D4D4D8] underline-offset-4 transition-colors hover:decoration-[#0A0A0A]"
                >
                  <span>Read the 10-bug fix playbook</span>
                  <ArrowUpRight className="h-4 w-4" strokeWidth={1.75} />
                </Link>
              </div>
            </div>

            <KineticFailureIndex />

            {/* Verified Live Store Audit Findings (Anonymized Production Captures) */}
            <div className="mt-16 rounded-[30px] border border-[#E4E4E7] bg-[#FAFAFA] p-7 sm:p-10">
              <div className="flex flex-col justify-between gap-4 border-b border-[#E4E4E7] pb-6 sm:flex-row sm:items-end">
                <div>
                  <p className="font-mono text-[11px] font-semibold uppercase tracking-[0.1em] text-[#059669]">
                    Verified External Telemetry · Anonymized Captures
                  </p>
                  <h3 className="mt-2 font-display text-[24px] font-medium leading-[1.15] tracking-[-0.025em] text-[#0A0A0A] sm:text-[30px]">
                    Real defects caught in the wild without admin access.
                  </h3>
                </div>
                <Link
                  href="/#audit"
                  className="inline-flex h-10 shrink-0 items-center gap-1.5 rounded-full bg-[#0A0A0A] px-5 text-[13px] font-medium text-white transition-colors hover:bg-[#262626]"
                >
                  <span>Test your own store free</span>
                  <ArrowRight className="h-3.5 w-3.5" />
                </Link>
              </div>

              <div className="mt-7 grid grid-cols-1 gap-5 md:grid-cols-3">
                {VERIFIED_AUDIT_OBSERVATIONS.map((obs) => (
                  <div
                    key={obs.segment}
                    className="flex flex-col justify-between rounded-[24px] border border-[#E4E4E7] bg-white p-6"
                  >
                    <div>
                      <div className="flex items-center justify-between gap-2">
                        <span className="font-mono text-[10px] font-semibold uppercase tracking-[0.08em] text-[#DC2626]">
                          {obs.badge}
                        </span>
                      </div>
                      <div className="mt-2.5 text-[12.5px] font-medium text-[#737373]">
                        {obs.segment}
                      </div>
                      <h4 className="mt-1 font-display text-[17.5px] font-medium leading-snug text-[#0A0A0A]">
                        {obs.defect}
                      </h4>
                      <p className="mt-3 text-[13.5px] leading-[1.65] text-[#52525B]">
                        {obs.finding}
                      </p>
                    </div>
                    <div className="mt-5 border-t border-[#F0F0F0] pt-3.5 text-[12.5px] font-medium leading-relaxed text-[#0A0A0A]">
                      {obs.impact}
                    </div>
                  </div>
                ))}
              </div>
            </div>
          </div>
        </section>

        {/* SECTION 3: 4-STAGE REAL-SHOPPER VERIFICATION */}
        <section
          id="pipeline"
          className="scroll-mt-20 border-t border-[#E4E4E7] bg-[#F5F5F4] text-[#0A0A0A]"
        >
          <div className="mx-auto max-w-[1280px] px-4 py-24 sm:px-8">
            <div className="mb-14 grid grid-cols-1 items-end gap-6 lg:grid-cols-12">
              <div className="lg:col-span-7">
                <p className="text-[13.5px] font-medium text-[#059669]">
                  How it works
                </p>
                <h2 className="font-display mt-3 text-[36px] font-medium leading-[1.04] tracking-[-0.03em] text-[#0A0A0A] sm:text-[50px]">
                  Tested like a real shopper. Zero code added to your store.
                </h2>
              </div>
              <div className="lg:col-span-5">
                <p className="text-[15.5px] leading-[1.7] text-[#52525B]">
                  Other QA tools ask you to embed another JavaScript SDK inside
                  your theme—slowing checkout and breaking whenever a deploy
                  fails. PixelWarden audits your live store externally from a
                  clean browser.
                </p>
              </div>
            </div>

            <VerificationPipelineShowcase />

            {/* ARCHITECTURE & PRIVACY */}
            <div id="security" className="mt-24 scroll-mt-24 pt-6">
              <div className="mb-10 flex flex-col justify-between gap-4 sm:flex-row sm:items-end">
                <div className="max-w-[640px]">
                  <p className="text-[13.5px] font-medium text-[#059669]">
                    Privacy &amp; security
                  </p>
                  <h2 className="font-display mt-3 text-[32px] font-medium leading-[1.08] tracking-[-0.03em] text-[#0A0A0A] sm:text-[42px]">
                    Safe for checkout. Blind to shopper data.
                  </h2>
                </div>
                <Link
                  href="/privacy"
                  className="inline-flex items-center gap-1.5 text-[14px] font-medium text-[#0A0A0A] underline decoration-[#D4D4D8] underline-offset-4 transition-colors hover:decoration-[#0A0A0A]"
                >
                  <span>Read Privacy &amp; Zero-PII Policy</span>
                  <ArrowUpRight className="h-4 w-4" strokeWidth={1.75} />
                </Link>
              </div>

              <div className="grid grid-cols-1 gap-5 lg:grid-cols-12">
                <div className="flex flex-col justify-between rounded-[28px] bg-[#0A0A0A] p-8 text-white sm:p-10 lg:col-span-7">
                  <div>
                    <h3 className="font-display text-[26px] font-medium leading-[1.15] tracking-[-0.025em] text-white sm:text-[32px]">
                      Read-only from the outside. Never inside your store.
                    </h3>
                    <p className="mt-4 max-w-[520px] text-[15px] leading-[1.7] text-[#A3A3A3]">
                      Every check runs inside a disposable browser container
                      that loads public storefront pages over HTTPS, inspects
                      outbound tracking calls, and shuts down seconds later. No
                      store Admin API access. No scripts injected into your
                      theme or checkout.
                    </p>
                  </div>

                  <div className="mt-9 rounded-[22px] border border-[#242424] bg-[#141414] p-5 sm:p-6">
                    <div className="flex flex-col items-stretch gap-3 sm:flex-row sm:items-center sm:justify-between">
                      <div className="flex-1 rounded-2xl border border-[#2C2C2C] bg-[#0A0A0A] px-4 py-3.5">
                        <div className="text-[11px] font-medium text-[#737373]">
                          Your storefront
                        </div>
                        <div className="mt-1 text-[13.5px] font-medium text-white">
                          Untouched DOM &amp; Checkout
                        </div>
                      </div>
                      <div className="hidden font-mono text-[12px] text-[#10B981] sm:block">
                        &rarr;
                      </div>
                      <div className="flex-1 rounded-2xl bg-white px-4 py-3.5 text-[#0A0A0A]">
                        <div className="text-[11px] font-medium text-[#059669]">
                          Isolated runner
                        </div>
                        <div className="mt-1 text-[13.5px] font-semibold text-[#0A0A0A]">
                          Disposable Chromium
                        </div>
                      </div>
                      <div className="hidden font-mono text-[12px] text-[#10B981] sm:block">
                        &rarr;
                      </div>
                      <div className="flex-1 rounded-2xl border border-[#2C2C2C] bg-[#0A0A0A] px-4 py-3.5">
                        <div className="text-[11px] font-medium text-[#737373]">
                          Your workspace
                        </div>
                        <div className="mt-1 text-[13.5px] font-medium text-white">
                          Encrypted Report &amp; Alert
                        </div>
                      </div>
                    </div>

                    <div className="mt-4 flex flex-wrap items-center gap-x-6 gap-y-2 border-t border-[#222222] pt-3.5 text-[12px] text-[#8C8C8C]">
                      <span>0 bytes storefront JS</span>
                      <span>0 store Admin API scopes</span>
                      <span>Container wiped after every sweep</span>
                    </div>
                  </div>
                </div>

                <div className="flex flex-col gap-5 lg:col-span-5">
                  <div className="flex flex-1 flex-col justify-between rounded-[28px] border border-[#E4E4E7] bg-white p-7 sm:p-8">
                    <div>
                      <p className="text-[12.5px] font-medium text-[#059669]">
                        GDPR &amp; CCPA safe by design
                      </p>
                      <h3 className="mt-2 font-display text-[22px] font-medium tracking-[-0.02em] text-[#0A0A0A]">
                        Zero shopper PII — ever.
                      </h3>
                      <p className="mt-3 text-[14.5px] leading-[1.7] text-[#52525B]">
                        Because checks run exclusively on anonymous synthetic
                        sessions and stop before checkout submission,
                        PixelWarden never touches real customer emails,
                        addresses, payment details, or order history.
                      </p>
                    </div>
                  </div>

                  <div className="flex flex-1 flex-col justify-between rounded-[28px] border border-[#E4E4E7] bg-white p-7 sm:p-8">
                    <div>
                      <p className="text-[12.5px] font-medium text-[#059669]">
                        Enterprise workspace isolation
                      </p>
                      <h3 className="mt-2 font-display text-[22px] font-medium tracking-[-0.02em] text-[#0A0A0A]">
                        PostgreSQL RLS &amp; signed webhooks.
                      </h3>
                      <p className="mt-3 text-[14.5px] leading-[1.7] text-[#52525B]">
                        Every organization is isolated at the database level
                        with PostgreSQL Row-Level Security, salted password
                        hashing, Google OAuth 2.0, DNS-backed SSRF defense, and
                        HMAC-SHA256 webhook verification.
                      </p>
                    </div>
                  </div>
                </div>
              </div>
            </div>
          </div>
        </section>

        {/* SECTION 4: 4-TIER PRICING MATRIX ($0 / $49 / $99 / $299) */}
        <section id="pricing" className="scroll-mt-20 bg-[#0A0A0A] text-white">
          <div className="mx-auto max-w-[1280px] px-4 py-24 sm:px-8">
            <div className="max-w-[740px]">
              <p className="text-[13.5px] font-medium text-[#10B981]">
                Pricing
              </p>
              <h2 className="font-display mt-3 text-[36px] font-medium leading-[1.04] tracking-[-0.03em] text-white sm:text-[52px]">
                Simple monthly plans. Zero session overages.
              </h2>
              <p className="mt-4 text-[15.5px] leading-relaxed text-[#A3A3A3]">
                Start free with 3 live audits per day, or upgrade for automated
                24-hour, 12-hour, and 6-hour monitoring, store baselines, and
                verified client fix receipts across 3 to 50 stores.
              </p>
            </div>

            {/* 4-Column Pricing Matrix */}
            <div className="mt-14 grid grid-cols-1 gap-5 md:grid-cols-2 xl:grid-cols-4">
              {PRICING_ORDER.map((tierKey) => {
                const plan = PLAN_LIMITS[tierKey];
                const isFeatured = tierKey === "agency";
                const href =
                  tierKey === "free"
                    ? "/#audit"
                    : user
                      ? `/dashboard?tab=billing&highlight=${tierKey}&checkout=1`
                      : `/signup?plan=${tierKey}`;

                return (
                  <div
                    key={tierKey}
                    className={`flex flex-col rounded-[28px] border p-7 transition-colors duration-200 ${
                      isFeatured
                        ? "border-white bg-white text-[#0A0A0A]"
                        : "border-[#262626] bg-[#141414] text-white hover:border-[#3D3D3D]"
                    }`}
                  >
                    <div className="flex min-h-[28px] items-center justify-between gap-2">
                      <span
                        className={`text-[13.5px] font-semibold tracking-[-0.01em] ${
                          isFeatured ? "text-[#0A0A0A]" : "text-[#D4D4D4]"
                        }`}
                      >
                        {plan.name}
                      </span>
                      {plan.badge && (
                        <span className="rounded-full border border-[#A7F3D0] bg-[#ECFDF5] px-3 py-0.5 text-[11px] font-semibold text-[#047857]">
                          {plan.badge}
                        </span>
                      )}
                    </div>

                    <div className="mt-5 flex items-baseline gap-1.5">
                      <span className="font-display text-[48px] font-medium leading-none tracking-[-0.04em]">
                        ${plan.priceUsd}
                      </span>
                      <span className="text-[13px] text-[#737373]">
                        / month
                      </span>
                    </div>
                    <div
                      className={`mt-2 text-[13px] font-medium ${
                        isFeatured ? "text-[#52525B]" : "text-[#A3A3A3]"
                      }`}
                    >
                      {plan.allocationLabel}
                    </div>

                    <p
                      className={`mt-5 min-h-[90px] text-[13.5px] leading-[1.6] ${
                        isFeatured ? "text-[#52525B]" : "text-[#B5B5B5]"
                      }`}
                    >
                      {plan.description}
                    </p>

                    <div className="mt-6">
                      <Link
                        href={href}
                        className={`inline-flex h-11 w-full items-center justify-center gap-1.5 rounded-full border text-[13px] font-semibold transition-colors ${
                          isFeatured
                            ? "border-[#0A0A0A] bg-[#0A0A0A] text-white hover:bg-[#262626]"
                            : tierKey === "free"
                              ? "border-[#383838] bg-[#1F1F1F] text-white hover:border-white"
                              : "border-white bg-white text-[#0A0A0A] hover:bg-[#E5E5E5]"
                        }`}
                      >
                        <span>{plan.ctaLabel}</span>
                        <ArrowRight className="h-3.5 w-3.5" strokeWidth={2} />
                      </Link>
                      <p className="mt-2.5 min-h-[30px] text-center text-[11.5px] leading-snug text-[#737373]">
                        {plan.ctaSubnote}
                      </p>
                    </div>

                    <div
                      className={`mt-7 border-t pt-6 ${
                        isFeatured ? "border-[#E4E4E7]" : "border-[#242424]"
                      }`}
                    >
                      <div className="text-[11px] font-semibold uppercase tracking-[0.08em] text-[#737373]">
                        What&apos;s included
                      </div>
                      <ul
                        className={`mt-4 divide-y ${
                          isFeatured ? "divide-[#EFEFEF]" : "divide-[#222222]"
                        }`}
                      >
                        {plan.features.map((feat) => (
                          <li
                            key={feat.label}
                            className="flex items-start gap-3 py-3 first:pt-1 last:pb-0"
                          >
                            <span
                              className={`mt-1.5 h-1.5 w-1.5 shrink-0 rounded-full ${
                                isFeatured ? "bg-[#059669]" : "bg-[#10B981]"
                              }`}
                            />
                            <div>
                              <div
                                className={`text-[13px] font-medium leading-snug ${
                                  isFeatured ? "text-[#0A0A0A]" : "text-[#F4F4F5]"
                                }`}
                              >
                                {feat.label}
                              </div>
                              {feat.detail && (
                                <div
                                  className={`mt-0.5 text-[11.5px] leading-relaxed ${
                                    isFeatured ? "text-[#737373]" : "text-[#8C8C8C]"
                                  }`}
                                >
                                  {feat.detail}
                                </div>
                              )}
                            </div>
                          </li>
                        ))}
                      </ul>
                    </div>
                  </div>
                );
              })}
            </div>

            {/* Rounded 35% Partner Strip */}
            <div className="mt-8 flex flex-col items-start justify-between gap-5 rounded-[28px] border border-[#262626] bg-[#141414] px-7 py-6 sm:flex-row sm:items-center">
              <div>
                <p className="text-[12.5px] font-medium text-[#10B981]">
                  Creator &amp; Consultant Partner Program · 35% lifetime recurring
                </p>
                <p className="mt-1.5 text-[15px] text-white">
                  Earn <span className="font-mono font-medium">$17.15/mo</span>{" "}
                  per Starter,{" "}
                  <span className="font-mono font-medium">$34.65/mo</span> per
                  Agency, and{" "}
                  <span className="font-mono font-medium">$104.65/mo</span> per
                  Scale referral for life.
                </p>
              </div>
              <Link
                href="/partners"
                className="inline-flex h-10 shrink-0 items-center justify-center rounded-full border border-white px-6 text-[13px] font-medium text-white transition-colors hover:bg-white hover:text-[#0A0A0A]"
              >
                Open Partner Portal
              </Link>
            </div>
          </div>
        </section>

        {/* SECTION 5: FREQUENTLY ASKED QUESTIONS */}
        <section className="bg-white text-[#0A0A0A]">
          <div className="mx-auto max-w-[1280px] px-4 py-24 sm:px-8">
            <div className="grid grid-cols-1 gap-12 lg:grid-cols-12">
              <div className="lg:col-span-4">
                <p className="text-[13.5px] font-medium text-[#059669]">
                  FAQ
                </p>
                <h2 className="font-display mt-3 text-[34px] font-medium leading-[1.06] tracking-[-0.03em] text-[#0A0A0A]">
                  Frequently asked questions.
                </h2>
                <p className="mt-4 text-[15px] leading-[1.7] text-[#52525B]">
                  Running headless Next.js or Hydrogen, WooCommerce, multi-geo
                  stores, or custom Stape CNAME setups? Message our engineering
                  team directly.
                </p>
                <div className="mt-6">
                  <Link
                    href="/support"
                    className="inline-flex h-11 items-center gap-2 rounded-full bg-[#0A0A0A] px-6 text-[13.5px] font-medium text-white transition-colors hover:bg-[#262626]"
                  >
                    <span>Ask an engineer</span>
                    <ArrowRight className="h-3.5 w-3.5" />
                  </Link>
                </div>
              </div>

              <div className="space-y-3 lg:col-span-8">
                {FAQS.map((item, idx) => (
                  <details
                    key={item.q}
                    open={idx === 0}
                    className="group rounded-[24px] border border-[#E4E4E7] bg-[#FAFAFA] px-6 py-5 transition-colors open:border-[#0A0A0A] open:bg-white sm:px-7 sm:py-6"
                  >
                    <summary className="flex cursor-pointer list-none items-center justify-between gap-4 font-display text-[17.5px] font-medium leading-snug text-[#0A0A0A] [&::-webkit-details-marker]:hidden">
                      <span>{item.q}</span>
                      <span className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-full border border-[#D4D4D8] bg-white text-[#0A0A0A] transition-transform duration-200 group-open:rotate-45 group-open:border-[#0A0A0A] group-open:bg-[#0A0A0A] group-open:text-white">
                        <Plus className="h-4 w-4" strokeWidth={1.75} />
                      </span>
                    </summary>
                    <p className="mt-4 border-t border-[#EFEFEF] pt-4 text-[14.5px] leading-[1.78] text-[#52525B]">
                      {item.a}
                    </p>
                  </details>
                ))}
              </div>
            </div>
          </div>
        </section>
      </main>

      <Footer />
    </div>
  );
}
