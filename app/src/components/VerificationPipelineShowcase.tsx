"use client";

import React, { useState } from "react";
import Link from "next/link";
import { ArrowRight } from "lucide-react";

const PIPELINE_STAGES = [
  {
    step: "01",
    label: "Storefront Render",
    duration: "1.2s",
    headline: "Boots a clean external Chromium browser — zero script installed.",
    summary:
      "Instead of injecting another third-party SDK into theme.liquid that slows Core Web Vitals and dies whenever a theme push throws a JS error, PixelWarden visits your live storefront like a real first-time shopper.",
    checks: [
      "Resolves live product catalog & active variant inventory across Shopify, Woo, Magento & BigCommerce",
      "Hooks window.dataLayer & browser network stack before first byte executes",
      "Captures baseline PageView counts for GA4, Meta Pixel & TikTok Pixel",
    ],
    signalLine: "ENGINE  External Chromium v2.1 · 0 bytes added to your storefront",
  },
  {
    step: "02",
    label: "Consent Negotiation",
    duration: "0.6s",
    headline: "Interacts with live cookie banners before auditing revenue events.",
    summary:
      "Most false-positive tracking alerts happen because bots never click 'Accept' on Pandectes, OneTrust, Cookiebot, or Shopify Privacy API banners. PixelWarden negotiates consent state and verifies Google Consent Mode v2 transitions.",
    checks: [
      "Detects & clicks active CMP banners (Pandectes, OneTrust, Cookiebot, Shopify)",
      "Inspects gcs & gcd consent flags on outbound GA4 /g/collect payloads",
      "Flags silent post-consent tag suppression before ad attribution flatlines",
    ],
    signalLine: "CONSENT analytics_storage=granted · ad_user_data=granted verified",
  },
  {
    step: "03",
    label: "Cart & Checkout Init",
    duration: "2.4s",
    headline: "Confirms a real cart API mutation and tests Checkout initiation.",
    summary:
      "Clicking a disabled button creates fake alerts. PixelWarden locates an available SKU, triggers Add to Cart, verifies HTTP 200 cart mutation (Shopify /cart/add.js, WooCommerce, Magento, GraphQL), then enters Checkout cleanly before payment to verify begin_checkout and InitiateCheckout.",
    checks: [
      "Verifies HTTP 200 OK cart mutation before grading AddToCart or add_to_cart",
      "Tests Checkout initiation safely before billing (begin_checkout & InitiateCheckout)",
      "Inspects dataLayer pushes vs actual outbound GA4 & Meta network calls",
    ],
    signalLine: "CHECKOUT POST /cart/add.js 200 OK -> /checkouts begin_checkout inspected",
  },
  {
    step: "04",
    label: "CAPI Dedup & Receipts",
    duration: "0.4s",
    headline: "Audits Meta CAPI event_ids, Purchase order match, and fix receipts.",
    summary:
      "Inspect outbound browser hits against each store's baseline, verify Meta event_id pairing for CAPI deduplication, and optionally connect Shopify Checkout Customer Events for 7-day Order-vs-Pixel Purchase Match telemetry. Once fixed, generate a dated Verified Resolved client receipt.",
    checks: [
      "Audits browser Meta event_id presence to prevent CAPI double-counting",
      "Alerts immediately when expected GA4 or Meta IDs go silent after deploys",
      "Optional 0-PII Shopify Custom Pixel + Webhook tracks real Purchase match %",
    ],
    signalLine: "RECEIPT  Find it -> Explain it -> Retest -> Verified Resolved client proof",
  },
];

export function VerificationPipelineShowcase() {
  const [activeIdx, setActiveIdx] = useState(0);
  const current = PIPELINE_STAGES[activeIdx];

  return (
    <div className="space-y-5">
      {/* 4 Interactive Stage Selector Cards — Zero inner gray pill clutter */}
      <div className="grid grid-cols-1 gap-3.5 sm:grid-cols-2 lg:grid-cols-4">
        {PIPELINE_STAGES.map((stage, idx) => {
          const active = idx === activeIdx;
          return (
            <button
              key={stage.step}
              type="button"
              onClick={() => setActiveIdx(idx)}
              className={`flex cursor-pointer flex-col justify-between rounded-[22px] border p-5 text-left transition-all ${
                active
                  ? "border-[#0A0A0A] bg-[#0A0A0A] text-white"
                  : "border-[#E4E4E7] bg-white text-[#0A0A0A] hover:border-[#A3A3A3]"
              }`}
            >
              <div className="flex w-full items-center justify-between text-[12px]">
                <span className={active ? "text-[#A3A3A3]" : "text-[#737373]"}>
                  Step {stage.step}
                </span>
                <span
                  className={`font-mono text-[11.5px] ${
                    active ? "text-[#D4D4D4]" : "text-[#737373]"
                  }`}
                >
                  {stage.duration}
                </span>
              </div>
              <div className="mt-4 font-display text-[19px] font-medium tracking-[-0.02em]">
                {stage.label}
              </div>
            </button>
          );
        })}
      </div>

      {/* Rounded Inspection Detail Canvas */}
      <div className="grid grid-cols-1 gap-8 rounded-[28px] border border-[#E4E4E7] bg-white p-7 sm:p-10 lg:grid-cols-12">
        <div className="flex flex-col justify-between lg:col-span-6">
          <div>
            <p className="text-[13px] font-medium text-[#737373]">
              Step {current.step} &mdash; {current.label}
            </p>
            <h3 className="mt-3 font-display text-[26px] font-medium leading-[1.14] tracking-[-0.025em] text-[#0A0A0A] sm:text-[32px]">
              {current.headline}
            </h3>
            <p className="mt-4 text-[15px] leading-[1.7] text-[#52525B]">
              {current.summary}
            </p>
          </div>

          <div className="mt-8">
            <Link
              href="/#audit"
              className="inline-flex h-11 items-center gap-2 rounded-full bg-[#0A0A0A] px-6 text-[13.5px] font-medium text-white transition-colors hover:bg-[#262626]"
            >
              <span>Watch it inspect your live store</span>
              <ArrowRight className="h-4 w-4" strokeWidth={1.75} />
            </Link>
          </div>
        </div>

        <div className="flex flex-col justify-between rounded-[22px] bg-[#0A0A0A] p-6 text-white sm:p-7 lg:col-span-6">
          <div>
            <div className="text-[12.5px] font-medium text-[#A3A3A3]">
              Checks executed in this step
            </div>
            <ul className="mt-5 space-y-3">
              {current.checks.map((item, i) => (
                <li
                  key={item}
                  className="flex items-start gap-3.5 rounded-2xl border border-[#222222] bg-[#141414] px-4 py-3.5 text-[13.5px] leading-relaxed text-[#E5E5E5]"
                >
                  <span className="mt-0.5 inline-flex h-5 w-5 shrink-0 items-center justify-center rounded-full bg-[#10B981]/15 font-mono text-[10px] font-semibold text-[#10B981]">
                    {i + 1}
                  </span>
                  <span>{item}</span>
                </li>
              ))}
            </ul>
          </div>

          <div className="mt-6 rounded-2xl border border-[#10B981]/25 bg-[#10B981]/[0.07] px-4 py-3 font-mono text-[11.5px] text-[#A7F3D0]">
            {current.signalLine}
          </div>
        </div>
      </div>
    </div>
  );
}
