"use client";

import React, { useState } from "react";
import Link from "next/link";
import { ArrowUpRight, Minus, Plus } from "lucide-react";

const FAILURE_ROWS = [
  {
    id: "sample-meta-dup",
    category: "Meta Pixel Deduplication",
    title: "Duplicate AddToCart Without Matching event_id",
    metric: "2.0x CPA distortion",
    detail:
      "Both a platform's native Facebook integration (Shopify, WooCommerce, or BigCommerce) and an orphaned theme or GTM tag fire AddToCart simultaneously. Advantage+ over-credits upper-funnel intent and optimizes cold spend toward weak traffic.",
    trace: [
      "00:03.1  CART  POST /cart/add.js (qty=1, value=59.95 USD) -> 200 OK",
      "00:03.3  META  POST facebook.com/tr?id=729684632075757&ev=AddToCart&eid=sh-9a21",
      "00:03.4  META  POST facebook.com/tr?id=729684632075757&ev=AddToCart&eid=gtm-4c08",
      "00:03.5  FAIL  META_DUPLICATE_ADDTOCART (missing matching event_id deduplication)",
    ],
  },
  {
    id: "sample-datalayer-drop",
    category: "GA4 & DataLayer",
    title: "Silent DataLayer Drop After Consent Acceptance",
    metric: "0% cart telemetry",
    detail:
      'Shoppers accept your cookie banner and trigger a real cart mutation. window.dataLayer pushes "add_to_cart", but a misconfigured GTM trigger or Consent Mode setting blocks google-analytics.com/g/collect.',
    trace: [
      "00:01.8  CMP   CLICK .cc-btn.cc-allow -> analytics_storage=granted",
      "00:03.2  CART  POST /cart/add.js (qty=1, value=44.00 USD) -> 200 OK",
      '00:03.3  DL    window.dataLayer.push({"event":"add_to_cart","value":44.00})',
      "00:05.8  FAIL  DATALAYER_ADD_TO_CART_DROPPED (0 GA4 /g/collect hits dispatched)",
    ],
  },
  {
    id: "sample-ga4-dup",
    category: "GA4 Ecommerce",
    title: "Double Product PageView Inflating Store Sessions",
    metric: "-50% PDP conversion",
    detail:
      "Overlapping native Google Channel plugins and GTM Enhanced Measurement fire page_view twice on every product load—cutting reported PDP conversion rate in half and invalidating CRO experiments.",
    trace: [
      "00:01.2  GET   /products/single-origin-reserve -> 200 OK",
      "00:01.6  GA4   POST analytics.google.com/g/collect?tid=G-EVQC29SQBF&en=page_view",
      "00:02.0  GA4   POST analytics.google.com/g/collect?tid=G-EVQC29SQBF&en=page_view",
      "00:02.1  FAIL  GA4_DUPLICATE_PAGEVIEW (identical path fired 2x on single PDP load)",
    ],
  },
  {
    id: "sample-datalayer-drop",
    category: "Agency Operations",
    title: "15–50 Client Stores Audited & Verified Resolved",
    metric: "12h & 6h checks",
    detail:
      "Client developers push theme edits on Friday afternoon without notifying the paid-media agency. PixelWarden catches baseline drift automatically, emails only new issues, and generates Before/After Verified Resolved receipts once fixed.",
    trace: [
      "06:00.0  CRON   Batched Chromium sweep started across 15 agency stores",
      "06:01.2  PASS   14/15 storefronts verified clean (4/4 funnel stages)",
      "06:01.7  FAIL   1 regression detected -> deduplicated alert emailed",
      "07:14.0  FIXED  Retest passed 4/4 -> Client Fix Receipt link generated",
    ],
  },
];

export function KineticFailureIndex() {
  const [openIdx, setOpenIdx] = useState<number | null>(0);

  return (
    <div className="space-y-3.5">
      {FAILURE_ROWS.map((row, idx) => {
        const isOpen = idx === openIdx;
        return (
          <div
            key={row.title}
            className={`overflow-hidden rounded-[26px] border transition-colors duration-200 ${
              isOpen
                ? "border-[#0A0A0A] bg-[#0A0A0A] text-white"
                : "border-[#E4E4E7] bg-white text-[#0A0A0A] hover:border-[#B5B5BD] hover:bg-[#FAFAFA]"
            }`}
          >
            <button
              type="button"
              aria-expanded={isOpen}
              onClick={() => setOpenIdx((prev) => (prev === idx ? null : idx))}
              className="flex w-full cursor-pointer flex-col gap-3 px-6 py-6 text-left sm:flex-row sm:items-center sm:justify-between sm:px-8 sm:py-7"
            >
              <div className="flex flex-col gap-1">
                <span className="text-[12.5px] font-medium text-[#737373]">
                  {row.category}
                </span>
                <span className="font-display text-[20px] font-medium tracking-[-0.02em] sm:text-[25px]">
                  {row.title}
                </span>
              </div>

              <div className="flex items-center justify-between gap-5 sm:justify-end">
                <span
                  className={`font-mono text-[12.5px] font-medium ${
                    idx === 3
                      ? isOpen
                        ? "text-[#6EE7B7]"
                        : "text-[#059669]"
                      : isOpen
                        ? "text-[#FDA4AF]"
                        : "text-[#DC2626]"
                  }`}
                >
                  {row.metric}
                </span>
                <span
                  className={`inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-full border ${
                    isOpen
                      ? "border-[#333333] bg-[#181818] text-white"
                      : "border-[#E4E4E7] bg-white text-[#0A0A0A]"
                  }`}
                >
                  {isOpen ? (
                    <Minus className="h-4 w-4" strokeWidth={1.75} />
                  ) : (
                    <Plus className="h-4 w-4" strokeWidth={1.75} />
                  )}
                </span>
              </div>
            </button>

            {isOpen && (
              <div className="grid grid-cols-1 gap-8 border-t border-[#222222] px-6 pb-8 pt-6 sm:px-8 lg:grid-cols-12">
                <div className="flex flex-col justify-between lg:col-span-5">
                  <p className="text-[14.5px] leading-[1.7] text-[#D4D4D4]">
                    {row.detail}
                  </p>
                  <div className="mt-6">
                    <Link
                      href={`/report/${row.id}`}
                      className="inline-flex items-center gap-1.5 rounded-full bg-white px-5 py-2.5 text-[13px] font-semibold text-[#0A0A0A] transition-colors hover:bg-[#E5E5E5]"
                    >
                      <span>Inspect full sample report</span>
                      <ArrowUpRight className="h-3.5 w-3.5" strokeWidth={2} />
                    </Link>
                  </div>
                </div>

                <div className="rounded-[20px] border border-[#262626] bg-[#141414] p-5 font-mono text-[11.5px] leading-[1.8] text-[#D4D4D4] lg:col-span-7">
                  <div className="mb-3 border-b border-[#262626] pb-2 text-[10.5px] uppercase tracking-[0.08em] text-[#737373]">
                    Captured Headless Chromium Trace
                  </div>
                  <div className="space-y-1.5">
                    {row.trace.map((line, i) => (
                      <div
                        key={i}
                        className={`whitespace-pre-wrap break-words ${
                          line.includes("  FAIL  ")
                            ? "rounded-xl border border-[#F43F5E]/35 bg-[#F43F5E]/15 px-3 py-1 font-semibold text-[#FDA4AF]"
                            : line.includes("  PASS  ")
                              ? "text-[#6EE7B7]"
                              : "text-[#D4D4D4]"
                        }`}
                      >
                        {line}
                      </div>
                    ))}
                  </div>
                </div>
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}
