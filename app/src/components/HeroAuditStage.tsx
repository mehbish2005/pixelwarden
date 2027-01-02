"use client";

import React, { useEffect, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { ArrowRight, ArrowUpRight, Check, X } from "lucide-react";
import { CHROME_WEB_STORE_URL } from "@/lib/types";

interface TelemetryPoint {
  day: string;
  reported: number;
  verified: number;
}

interface TelemetryScenario {
  id: string;
  tab: string;
  store: string;
  metricTitle: string;
  headlineStat: string;
  impactNote: string;
  incidentIndex: number;
  incidentLabel: string;
  payloadTitle: string;
  payloadLines: string[];
  checkpoints: {
    label: string;
    value: string;
    status: "pass" | "fail";
  }[];
  points: TelemetryPoint[];
}

const SCENARIOS: TelemetryScenario[] = [
  {
    id: "sample-meta-dup",
    tab: "Meta 2x AddToCart",
    store: "wellness-dtc.myshopify.com",
    metricTitle: "Reported Meta AddToCart vs. verified store cart events",
    headlineStat: "+100% over-reported",
    impactNote: "Advantage+ bidding over-credits upper-funnel clicks by 2x.",
    incidentIndex: 8,
    incidentLabel: "Dec 07 · Theme deploy added duplicate fbq()",
    payloadTitle: "META_DUPLICATE_ADDTOCART",
    payloadLines: [
      "POST /cart/add.js -> 200 OK (qty=1, $59.95)",
      "POST facebook.com/tr?ev=AddToCart&eid=sh-9a21",
      "POST facebook.com/tr?ev=AddToCart&eid=gtm-4c08",
    ],
    checkpoints: [
      { label: "Storefront render", value: "0.9s · 0ms added", status: "pass" },
      { label: "Cookie banner", value: "Accepted", status: "pass" },
      { label: "Shopify /cart/add.js", value: "200 OK · 1 item", status: "pass" },
      { label: "Meta Pixel dedup", value: "2x fire · no event_id", status: "fail" },
    ],
    points: [
      { day: "Nov 29", reported: 482, verified: 478 },
      { day: "Nov 30", reported: 510, verified: 505 },
      { day: "Dec 01", reported: 495, verified: 492 },
      { day: "Dec 02", reported: 528, verified: 524 },
      { day: "Dec 03", reported: 540, verified: 536 },
      { day: "Dec 04", reported: 518, verified: 515 },
      { day: "Dec 05", reported: 562, verified: 558 },
      { day: "Dec 06", reported: 548, verified: 545 },
      { day: "Dec 07", reported: 1124, verified: 561 },
      { day: "Dec 08", reported: 1188, verified: 593 },
      { day: "Dec 09", reported: 1152, verified: 576 },
      { day: "Dec 10", reported: 1210, verified: 604 },
      { day: "Dec 11", reported: 1196, verified: 597 },
      { day: "Dec 12", reported: 1244, verified: 621 },
    ],
  },
  {
    id: "sample-datalayer-drop",
    tab: "GA4 Consent Drop",
    store: "roast-collective.com",
    metricTitle: "Dispatched GA4 add_to_cart hits vs. verified store carts",
    headlineStat: "0% captured",
    impactNote: "Cookie banner update silently stopped GA4 ecommerce hits.",
    incidentIndex: 7,
    incidentLabel: "Dec 06 · Cookie banner update blocked GTM",
    payloadTitle: "DATALAYER_ADD_TO_CART_DROPPED",
    payloadLines: [
      "CMP  CLICK .cc-allow -> analytics_storage=granted",
      "DL   dataLayer.push({event:'add_to_cart', value:44})",
      "GA4  0 outbound /g/collect hits within 2,500ms",
    ],
    checkpoints: [
      { label: "Storefront render", value: "1.1s · 0ms added", status: "pass" },
      { label: "Cookie banner", value: "Pandectes accepted", status: "pass" },
      { label: "Shopify /cart/add.js", value: "200 OK · 1 item", status: "pass" },
      { label: "GA4 /g/collect", value: "0 hits dispatched", status: "fail" },
    ],
    points: [
      { day: "Nov 29", reported: 612, verified: 618 },
      { day: "Nov 30", reported: 635, verified: 640 },
      { day: "Dec 01", reported: 598, verified: 604 },
      { day: "Dec 02", reported: 644, verified: 650 },
      { day: "Dec 03", reported: 660, verified: 664 },
      { day: "Dec 04", reported: 628, verified: 634 },
      { day: "Dec 05", reported: 672, verified: 676 },
      { day: "Dec 06", reported: 0, verified: 688 },
      { day: "Dec 07", reported: 0, verified: 702 },
      { day: "Dec 08", reported: 0, verified: 695 },
      { day: "Dec 09", reported: 0, verified: 718 },
      { day: "Dec 10", reported: 0, verified: 710 },
      { day: "Dec 11", reported: 0, verified: 734 },
      { day: "Dec 12", reported: 0, verified: 742 },
    ],
  },
  {
    id: "sample-ga4-dup",
    tab: "Double PageView",
    store: "studio-nordic.co",
    metricTitle: "Reported GA4 product page_view hits vs. real browser loads",
    headlineStat: "-50% reported CVR",
    impactNote: "Google Channel & GTM both fire page_view on every PDP load.",
    incidentIndex: 6,
    incidentLabel: "Dec 05 · GTM & Shopify Google Channel overlap",
    payloadTitle: "GA4_DUPLICATE_PAGEVIEW",
    payloadLines: [
      "GET  /products/single-origin-reserve -> 200 OK",
      "GA4  POST /g/collect?tid=G-EVQC29SQBF&en=page_view",
      "GA4  POST /g/collect?tid=G-EVQC29SQBF&en=page_view",
    ],
    checkpoints: [
      { label: "Storefront render", value: "0.8s · 0ms added", status: "pass" },
      { label: "Cookie banner", value: "Implicit / US", status: "pass" },
      { label: "Product page DOM", value: "200 OK · variant ready", status: "pass" },
      { label: "GA4 page_view", value: "Fired 2x on 1 load", status: "fail" },
    ],
    points: [
      { day: "Nov 29", reported: 540, verified: 536 },
      { day: "Nov 30", reported: 565, verified: 560 },
      { day: "Dec 01", reported: 552, verified: 550 },
      { day: "Dec 02", reported: 580, verified: 576 },
      { day: "Dec 03", reported: 594, verified: 590 },
      { day: "Dec 04", reported: 572, verified: 570 },
      { day: "Dec 05", reported: 1168, verified: 584 },
      { day: "Dec 06", reported: 1192, verified: 596 },
      { day: "Dec 07", reported: 1140, verified: 570 },
      { day: "Dec 08", reported: 1218, verified: 609 },
      { day: "Dec 09", reported: 1204, verified: 602 },
      { day: "Dec 10", reported: 1236, verified: 618 },
      { day: "Dec 11", reported: 1222, verified: 611 },
      { day: "Dec 12", reported: 1260, verified: 630 },
    ],
  },
];

const PROOF_METRICS = [
  { value: "0ms", label: "Added to storefront speed" },
  { value: "35s", label: "Full browser funnel audit" },
  { value: "4/4", label: "Verified funnel coverage gates" },
  { value: "Zero", label: "Shopper PII collected" },
];

export function HeroAuditStage() {
  const router = useRouter();
  const [domain, setDomain] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [quotaInfo, setQuotaInfo] = useState<{
    remaining24h: number;
    dailyLimit: number;
  } | null>(null);

  useEffect(() => {
    if (typeof window !== "undefined") {
      const qDomain = new URLSearchParams(window.location.search).get("domain");
      if (qDomain) {
        setDomain(qDomain.trim().slice(0, 120));
      }
    }
    let active = true;
    fetch("/api/scans?quota=1", { cache: "no-store" })
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => {
        if (active && d && typeof d.remaining24h === "number") {
          setQuotaInfo({ remaining24h: d.remaining24h, dailyLimit: d.dailyLimit });
        }
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, []);
  const [scenarioIdx, setScenarioIdx] = useState(0);
  const [hoveredIdx, setHoveredIdx] = useState<number | null>(null);

  const scenario = SCENARIOS[scenarioIdx];
  const activePointIdx =
    hoveredIdx !== null ? hoveredIdx : scenario.incidentIndex;
  const activePoint = scenario.points[activePointIdx];
  const isBrokenDay = activePointIdx >= scenario.incidentIndex;

  // Chart coordinate space (560 x 196)
  const W = 560;
  const H = 196;
  const padL = 36;
  const padR = 14;
  const padT = 18;
  const padB = 28;
  const plotW = W - padL - padR;
  const plotH = H - padT - padB;
  const maxVal = 1400;

  const getX = (i: number) =>
    padL + (i / (scenario.points.length - 1)) * plotW;
  const getY = (v: number) =>
    padT + plotH - (Math.min(v, maxVal) / maxVal) * plotH;

  const reportedCoords = scenario.points.map((p, i) => ({
    x: getX(i),
    y: getY(p.reported),
  }));
  const verifiedCoords = scenario.points.map((p, i) => ({
    x: getX(i),
    y: getY(p.verified),
  }));

  // Split reported curve cleanly into Healthy pre-incident segment & Crimson broken segment
  const healthySegment = reportedCoords
    .slice(0, scenario.incidentIndex)
    .map((pt, i) => `${i === 0 ? "M" : "L"} ${pt.x.toFixed(1)} ${pt.y.toFixed(1)}`)
    .join(" ");

  const brokenPoints = reportedCoords.slice(scenario.incidentIndex - 1);
  const brokenSegment = brokenPoints
    .map((pt, i) => `${i === 0 ? "M" : "L"} ${pt.x.toFixed(1)} ${pt.y.toFixed(1)}`)
    .join(" ");

  const brokenArea = `${brokenSegment} L ${getX(scenario.points.length - 1).toFixed(1)} ${(padT + plotH).toFixed(1)} L ${getX(scenario.incidentIndex - 1).toFixed(1)} ${(padT + plotH).toFixed(1)} Z`;

  const verifiedLine = verifiedCoords
    .map((pt, i) => `${i === 0 ? "M" : "L"} ${pt.x.toFixed(1)} ${pt.y.toFixed(1)}`)
    .join(" ");

  const variancePct =
    activePoint.verified > 0
      ? Math.round(
          ((activePoint.reported - activePoint.verified) / activePoint.verified) *
            100
        )
      : 0;

  async function handleRunAudit(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    const cleaned = domain.trim();
    if (!cleaned) {
      setError("Enter a storefront domain to launch a live browser audit.");
      return;
    }

    setSubmitting(true);
    try {
      const res = await fetch("/api/scans", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ domain: cleaned }),
      });
      const data = await res.json();
      if (!res.ok) {
        setError(data.error || "Could not launch audit for that domain.");
        setSubmitting(false);
        return;
      }
      router.push(`/report/${data.scan.id}`);
    } catch {
      setError("Network error while starting audit. Please try again.");
      setSubmitting(false);
    }
  }

  return (
    <div id="audit" className="scroll-mt-28">
      {/* Human, High-Trust Founder Headline — Zero Jargon, Zero Pill Badges */}
      <div className="grid grid-cols-1 items-end gap-8 lg:grid-cols-12">
        <div className="lg:col-span-8">
          <p className="text-[14px] font-medium text-white">
            Find it · Explain it · Prove the fix — built for Shopify &amp; ecommerce agencies
          </p>
          <h1 className="font-display mt-4 text-[48px] font-medium leading-[0.98] tracking-[-0.04em] text-white sm:text-[72px] lg:text-[84px]">
            Catch broken pixels
            <br />
            within hours.
          </h1>
        </div>

        <div className="lg:col-span-4 lg:pb-2">
          <p className="text-[16px] leading-[1.68] text-[#A3A3A3]">
            Prove your client&apos;s tracking is fixed — with a real browser
            cart test, exact broken traces, and a Before/After receipt you can
            forward straight to your client.
          </p>
        </div>
      </div>

      {/* Apple-Rounded Live Audit Command Bar */}
      <div className="mt-10 rounded-[26px] border border-[#2F2F2F] bg-[#141414] p-2 transition-colors focus-within:border-[#52525B] sm:rounded-full">
        <form
          onSubmit={handleRunAudit}
          className="flex flex-col gap-2 sm:flex-row sm:items-center"
        >
          <label htmlFor="hero-domain-input" className="sr-only">
            Storefront Domain
          </label>
          <input
            id="hero-domain-input"
            type="text"
            value={domain}
            onChange={(e) => setDomain(e.target.value)}
            placeholder="Enter store domain, product URL, or Shopify ?preview_theme_id=... link"
            className="h-12 flex-1 rounded-full bg-transparent px-5 font-mono text-[14px] text-white placeholder:font-sans placeholder:text-[#737373] focus:outline-none"
            disabled={submitting}
          />
          <button
            type="submit"
            disabled={submitting}
            className="inline-flex h-12 shrink-0 cursor-pointer items-center justify-center gap-2 rounded-full bg-white px-7 text-[13.5px] font-semibold tracking-[-0.01em] text-[#0A0A0A] transition-colors hover:bg-[#E5E5E5] disabled:cursor-not-allowed disabled:opacity-60"
          >
            <span>{submitting ? "Launching browser..." : "Run free live audit"}</span>
            <ArrowRight className="h-4 w-4" strokeWidth={2} />
          </button>
        </form>
      </div>

      <div className="mt-3.5 flex flex-wrap items-center justify-between gap-3 px-3 text-[13px] text-[#737373]">
        <span>
          Free live browser check · No signup or credit card · Tests Homepage,
          Cookie Banner, Product Page &amp; Cart
          {quotaInfo
            ? ` · ${quotaInfo.remaining24h} of ${quotaInfo.dailyLimit} audits left today`
            : ""}
        </span>
        <a
          href={CHROME_WEB_STORE_URL}
          target="_blank"
          rel="noreferrer"
          className="inline-flex shrink-0 items-center gap-1.5 rounded-full border border-[#2F2F2F] bg-[#141414] px-3.5 py-1.5 text-[12.5px] font-medium text-white transition-colors hover:border-[#737373] hover:bg-[#1C1C1C]"
        >
          <span>Add to Chrome — Free</span>
          <ArrowUpRight className="h-3.5 w-3.5 text-[#A3A3A3]" strokeWidth={1.75} />
        </a>
      </div>
      {error && (
        <div className="mt-2 px-3">
          <span className="text-[13px] font-medium text-[#FB7185]" role="alert">
            {error}
          </span>
        </div>
      )}

      {/* INTERACTIVE LIVE MONITOR WINDOW (92% Monochrome + 8% Emerald/Crimson Signal) */}
      <div className="mt-11 overflow-hidden rounded-[32px] border border-[#242424] bg-[#111111]">
        {/* Window Top Header */}
        <div className="flex flex-col justify-between gap-4 border-b border-[#222222] px-6 py-4 sm:px-8 lg:flex-row lg:items-center">
          <div className="flex flex-col gap-0.5 sm:flex-row sm:items-center sm:gap-3">
            <span className="font-mono text-[13px] font-medium text-white">
              {scenario.store}
            </span>
            <span className="hidden text-[#404040] sm:inline">/</span>
            <span className="text-[12.5px] text-[#8C8C8C] sm:text-[13px]">
              Illustrative demo scenario
            </span>
          </div>

          <div className="grid grid-cols-3 items-center gap-1 rounded-full border border-[#262626] bg-[#0A0A0A] p-1 sm:inline-flex">
            {SCENARIOS.map((item, idx) => {
              const active = idx === scenarioIdx;
              return (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => {
                    setScenarioIdx(idx);
                    setHoveredIdx(null);
                  }}
                  className={`cursor-pointer truncate whitespace-nowrap rounded-full px-2.5 py-1.5 text-center text-[11px] font-medium transition-colors sm:px-4 sm:text-[12.5px] ${
                    active
                      ? "bg-white text-[#0A0A0A]"
                      : "text-[#A3A3A3] hover:text-white"
                  }`}
                >
                  {item.tab}
                </button>
              );
            })}
          </div>
        </div>

        {/* 12-Column Interactive Body */}
        <div className="grid grid-cols-1 divide-y divide-[#222222] lg:grid-cols-12 lg:divide-x lg:divide-y-0">
          {/* LEFT 7 COLUMNS: Surgical Emerald/Crimson Signal Area Chart */}
          <div className="flex flex-col justify-between p-6 sm:p-8 lg:col-span-7">
            <div className="flex flex-wrap items-end justify-between gap-4">
              <div>
                <p className="text-[13px] text-[#8C8C8C]">
                  {scenario.metricTitle}
                </p>
                <div className="mt-1.5 flex flex-wrap items-baseline gap-3">
                  <span className="font-display text-[30px] font-medium leading-none tracking-[-0.03em] text-[#FB7185] sm:text-[34px]">
                    {scenario.headlineStat}
                  </span>
                  <span className="text-[13px] text-[#A3A3A3]">
                    {scenario.incidentLabel}
                  </span>
                </div>
              </div>

              {/* Dynamic Hover Day Readout */}
              <div className="flex items-center gap-4 rounded-2xl border border-[#242424] bg-[#0A0A0A] px-4 py-2.5 text-[12px]">
                <div>
                  <div className="text-[11px] text-[#737373]">
                    {activePoint.day}
                  </div>
                  <div
                    className={`font-mono font-medium ${
                      isBrokenDay ? "text-[#FB7185]" : "text-white"
                    }`}
                  >
                    {activePoint.reported.toLocaleString("en-US")} reported
                  </div>
                </div>
                <div className="h-6 w-px bg-[#242424]" />
                <div>
                  <div className="text-[11px] text-[#737373]">
                    Verified carts
                  </div>
                  <div className="font-mono text-[#10B981]">
                    {activePoint.verified.toLocaleString("en-US")}{" "}
                    <span
                      className={
                        isBrokenDay ? "text-[#FB7185]" : "text-[#A3A3A3]"
                      }
                    >
                      ({variancePct >= 0 ? `+${variancePct}%` : `${variancePct}%`})
                    </span>
                  </div>
                </div>
              </div>
            </div>

            {/* Interactive SVG Area + Baseline Chart */}
            <div
              className="mt-6 rounded-[22px] border border-[#202020] bg-[#0A0A0A] px-4 pb-3 pt-5"
              onMouseLeave={() => setHoveredIdx(null)}
            >
              <svg
                viewBox={`0 0 ${W} ${H}`}
                className="h-[205px] w-full select-none"
                role="img"
                aria-label={`14-day telemetry chart for ${scenario.tab}`}
              >
                <defs>
                  <linearGradient
                    id={`pwBrokenGrad-${scenarioIdx}`}
                    x1="0"
                    y1="0"
                    x2="0"
                    y2="1"
                  >
                    <stop offset="0%" stopColor="#F43F5E" stopOpacity="0.22" />
                    <stop offset="100%" stopColor="#F43F5E" stopOpacity="0.0" />
                  </linearGradient>
                </defs>

                {[0, 400, 800, 1200].map((val) => {
                  const y = getY(val);
                  return (
                    <g key={val}>
                      <line
                        x1={padL}
                        y1={y}
                        x2={W - padR}
                        y2={y}
                        stroke="#1C1C1C"
                        strokeWidth="1"
                      />
                      <text
                        x={padL - 8}
                        y={y + 3.5}
                        textAnchor="end"
                        fill="#5C5C5C"
                        fontSize="9.5"
                        fontFamily="monospace"
                      >
                        {val}
                      </text>
                    </g>
                  );
                })}

                {/* Translucent crimson fill ONLY over the broken incident period */}
                <path
                  d={brokenArea}
                  fill={`url(#pwBrokenGrad-${scenarioIdx})`}
                />

                {/* Active/Hovered Vertical Hairline */}
                <line
                  x1={getX(activePointIdx)}
                  y1={padT}
                  x2={getX(activePointIdx)}
                  y2={padT + plotH}
                  stroke="#525252"
                  strokeDasharray="3 3"
                  strokeWidth="1"
                />

                {/* Verified Shopify Cart Baseline — Signal Emerald */}
                <path
                  d={verifiedLine}
                  fill="none"
                  stroke="#10B981"
                  strokeWidth="1.6"
                  strokeDasharray="4 4"
                />

                {/* Healthy Pre-Incident Reported Signal */}
                <path
                  d={healthySegment}
                  fill="none"
                  stroke="#E5E5E5"
                  strokeWidth="2.2"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                />

                {/* Broken Post-Incident Reported Signal — Alert Crimson */}
                <path
                  d={brokenSegment}
                  fill="none"
                  stroke="#F43F5E"
                  strokeWidth="2.4"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                />

                {/* Highlight markers on active day */}
                <circle
                  cx={getX(activePointIdx)}
                  cy={getY(activePoint.verified)}
                  r="3.5"
                  fill="#0A0A0A"
                  stroke="#10B981"
                  strokeWidth="1.75"
                />
                <circle
                  cx={getX(activePointIdx)}
                  cy={getY(activePoint.reported)}
                  r="5"
                  fill={isBrokenDay ? "#F43F5E" : "#FFFFFF"}
                  stroke="#0A0A0A"
                  strokeWidth="2"
                />

                {[0, 4, 8, 13].map((idx) => (
                  <text
                    key={idx}
                    x={getX(idx)}
                    y={H - 6}
                    textAnchor={
                      idx === 0 ? "start" : idx === 13 ? "end" : "middle"
                    }
                    fill="#666666"
                    fontSize="9.5"
                    fontFamily="monospace"
                  >
                    {scenario.points[idx].day}
                  </text>
                ))}

                {scenario.points.map((pt, i) => {
                  const colW = plotW / scenario.points.length;
                  return (
                    <rect
                      key={pt.day}
                      x={getX(i) - colW / 2}
                      y={padT}
                      width={colW}
                      height={plotH}
                      fill="transparent"
                      className="cursor-crosshair"
                      onMouseEnter={() => setHoveredIdx(i)}
                      onClick={() => setHoveredIdx(i)}
                    />
                  );
                })}
              </svg>

              <div className="mt-2 flex flex-wrap items-center justify-between gap-3 border-t border-[#1A1A1A] px-1 pt-3 text-[12px] text-[#737373]">
                <div className="flex items-center gap-5">
                  <span className="inline-flex items-center gap-2 text-[#FDA4AF]">
                    <span className="inline-block h-[2px] w-4 rounded-full bg-[#F43F5E]" />
                    Broken pixel signal
                  </span>
                  <span className="inline-flex items-center gap-2 text-[#6EE7B7]">
                    <span className="inline-block h-0 w-4 border-t border-dashed border-[#10B981]" />
                    Verified cart events
                  </span>
                </div>
                <span className="text-[11.5px] text-[#666666]">
                  Hover chart to inspect daily variance
                </span>
              </div>
            </div>

            <p className="mt-4 text-[13.5px] text-[#A3A3A3]">
              {scenario.impactNote}
            </p>
          </div>

          {/* RIGHT 5 COLUMNS: Emerald Pass / Crimson Fail Checkpoints + Payload */}
          <div className="flex flex-col justify-between bg-[#0E0E0E] p-6 sm:p-8 lg:col-span-5">
            <div>
              <div className="flex items-center justify-between">
                <span className="text-[13.5px] font-medium text-white">
                  Real-browser funnel audit
                </span>
                <span className="font-mono text-[11px] text-[#737373]">
                  4 checkpoints
                </span>
              </div>

              <div className="mt-4 space-y-2.5">
                {scenario.checkpoints.map((cp) => (
                  <div
                    key={cp.label}
                    className={`flex items-center justify-between rounded-2xl border px-4 py-3 text-[13px] ${
                      cp.status === "fail"
                        ? "border-[#F43F5E]/35 bg-[#F43F5E]/[0.08] text-white"
                        : "border-[#1F1F1F] bg-[#141414] text-[#D4D4D4]"
                    }`}
                  >
                    <div className="flex items-center gap-3">
                      <span
                        className={`inline-flex h-5 w-5 shrink-0 items-center justify-center rounded-full ${
                          cp.status === "fail"
                            ? "bg-[#F43F5E] text-white"
                            : "bg-[#10B981]/15 text-[#10B981]"
                        }`}
                      >
                        {cp.status === "fail" ? (
                          <X className="h-3 w-3" strokeWidth={2.5} />
                        ) : (
                          <Check className="h-3 w-3" strokeWidth={2.5} />
                        )}
                      </span>
                      <span className="font-medium">{cp.label}</span>
                    </div>
                    <span
                      className={`font-mono text-[11.5px] ${
                        cp.status === "fail"
                          ? "font-semibold text-[#FDA4AF]"
                          : "text-[#8C8C8C]"
                      }`}
                    >
                      {cp.value}
                    </span>
                  </div>
                ))}
              </div>

              <div className="mt-5 rounded-2xl border border-[#222222] bg-[#0A0A0A] p-4">
                <div className="flex items-center justify-between font-mono text-[10.5px]">
                  <span className="font-semibold text-white">
                    {scenario.payloadTitle}
                  </span>
                  <span className="font-semibold text-[#FB7185]">CRITICAL</span>
                </div>
                <div className="mt-2.5 space-y-1 font-mono text-[11px] leading-relaxed text-[#A3A3A3]">
                  {scenario.payloadLines.map((line) => (
                    <div key={line} className="truncate">
                      {line}
                    </div>
                  ))}
                </div>
              </div>
            </div>

            <div className="mt-6">
              <Link
                href={`/report/${scenario.id}`}
                className="inline-flex h-11 w-full items-center justify-center gap-2 rounded-full bg-white px-5 text-[13px] font-semibold text-[#0A0A0A] transition-colors hover:bg-[#E5E5E5]"
              >
                <span>Inspect full sample report</span>
                <ArrowUpRight className="h-4 w-4" strokeWidth={2} />
              </Link>
            </div>
          </div>
        </div>
      </div>

      {/* Calm Horizontal Proof Strip */}
      <div className="mt-8 grid grid-cols-2 gap-6 border-t border-[#1F1F1F] pt-8 sm:grid-cols-4">
        {PROOF_METRICS.map((item) => (
          <div key={item.label}>
            <div className="font-display text-[32px] font-medium leading-none tracking-[-0.03em] text-white sm:text-[38px]">
              {item.value}
            </div>
            <div className="mt-2 text-[13.5px] text-[#8C8C8C]">{item.label}</div>
          </div>
        ))}
      </div>
    </div>
  );
}
