"use client";

import React, { useEffect, useRef, useState } from "react";
import Link from "next/link";
import { ChevronDown, Menu, X } from "lucide-react";
import { BrandMark } from "./BrandMark";
import { CHROME_WEB_STORE_URL, type UserProfile } from "@/lib/types";

interface NavbarProps {
  user?: UserProfile | null;
  theme?: "dark" | "light";
}

type MenuKey = "product" | "solutions" | "resources";

interface DropdownItem {
  label: string;
  desc: string;
  href: string;
  tag?: string;
  external?: boolean;
}

const DROPDOWNS: Record<MenuKey, DropdownItem[]> = {
  product: [
    {
      label: "Free Live Audit",
      desc: "Scan any ecommerce storefront in 35 seconds with real Chromium.",
      href: "/#audit",
      tag: "Free",
    },
    {
      label: "Chrome Extension",
      desc: "Inspect Meta Pixel, GA4 & dataLayer live on any store tab.",
      href: CHROME_WEB_STORE_URL,
      tag: "Free",
      external: true,
    },
    {
      label: "Tracking Bugs We Catch",
      desc: "Duplicate Meta AddToCart, GA4 consent drops & 2x PageViews.",
      href: "/#cases",
    },
    {
      label: "How External QA Works",
      desc: "4-stage real shopper verification with zero storefront scripts.",
      href: "/#pipeline",
    },
    {
      label: "Security & Privacy",
      desc: "Read-only external execution with zero shopper PII touched.",
      href: "/#security",
    },
    {
      label: "Live Sample Report",
      desc: "Inspect an interactive storefront audit & Proof Card PNG.",
      href: "/report/sample-meta-dup",
    },
  ],
  solutions: [
    {
      label: "For Ecommerce Brands",
      desc: "Protect Meta & Google ROAS on Shopify, Woo & headless ($49/mo).",
      href: "/#pricing",
    },
    {
      label: "For Agencies & CRO Teams",
      desc: "Monitor 15 client stores every 12h + client fix receipts ($99/mo).",
      href: "/#pricing",
      tag: "Founding",
    },
    {
      label: "For Multi-Brand Scale",
      desc: "6-hour sweeps, fix receipts & 50 stores ($299/mo).",
      href: "/#pricing",
    },
    {
      label: "Creator & Consultant Partners",
      desc: "Earn 35% lifetime recurring commissions on every referral.",
      href: "/partners",
    },
  ],
  resources: [
    {
      label: "Tracking Fix Playbook",
      desc: "Developer code guides for resolving the 6 costliest pixel bugs.",
      href: "/docs",
    },
    {
      label: "Engineering Support",
      desc: "Direct ticket desk with 1h, 4h & 12h guaranteed SLAs.",
      href: "/support",
    },
    {
      label: "Privacy & Zero-PII Policy",
      desc: "How our isolated browser runners stay GDPR & CCPA safe.",
      href: "/privacy",
    },
  ],
};

export function Navbar({ user, theme = "dark" }: NavbarProps) {
  const [mobileOpen, setMobileOpen] = useState(false);
  const [openMenu, setOpenMenu] = useState<MenuKey | null>(null);
  const closeTimeout = useRef<ReturnType<typeof setTimeout> | null>(null);
  const navRef = useRef<HTMLDivElement | null>(null);
  const isDark = theme === "dark";

  useEffect(() => {
    function handleOutside(e: MouseEvent) {
      if (navRef.current && !navRef.current.contains(e.target as Node)) {
        setOpenMenu(null);
      }
    }
    function handleKeyDown(e: KeyboardEvent) {
      if (e.key === "Escape") {
        setOpenMenu(null);
        setMobileOpen(false);
      }
    }
    document.addEventListener("mousedown", handleOutside);
    document.addEventListener("keydown", handleKeyDown);
    return () => {
      document.removeEventListener("mousedown", handleOutside);
      document.removeEventListener("keydown", handleKeyDown);
    };
  }, []);

  function openDropdown(key: MenuKey) {
    if (closeTimeout.current) clearTimeout(closeTimeout.current);
    setOpenMenu(key);
  }

  function scheduleClose() {
    closeTimeout.current = setTimeout(() => setOpenMenu(null), 160);
  }

  return (
    <header
      className={`sticky top-0 z-40 w-full border-b backdrop-blur-xl transition-colors ${
        isDark
          ? "border-[#1F1F1F] bg-[#0A0A0A]/92 text-white"
          : "border-[#E4E4E7] bg-white/92 text-[#0A0A0A]"
      }`}
    >
      <div className="mx-auto flex h-[74px] max-w-[1280px] items-center justify-between px-4 sm:px-8">
        <Link href="/" className="focus:outline-none">
          <BrandMark tone={isDark ? "light" : "dark"} size="md" animated />
        </Link>

        {/* Enterprise 5-Slot Rounded Pill Nav With Interactive Dropdowns */}
        <div ref={navRef} className="relative hidden lg:block">
          <nav
            className={`flex items-center gap-1 rounded-full border p-1.5 text-[13.5px] font-medium ${
              isDark
                ? "border-[#262626] bg-[#141414]/95 text-[#B5B5B5]"
                : "border-[#E4E4E7] bg-[#F5F5F4]/95 text-[#52525B]"
            }`}
          >
            {(
              [
                ["product", "Product"],
                ["solutions", "Solutions"],
              ] as [MenuKey, string][]
            ).map(([key, label]) => {
              const active = openMenu === key;
              return (
                <div
                  key={key}
                  onMouseEnter={() => openDropdown(key)}
                  onMouseLeave={scheduleClose}
                >
                  <button
                    type="button"
                    aria-expanded={active}
                    onClick={() => setOpenMenu(active ? null : key)}
                    className={`inline-flex cursor-pointer items-center gap-1 rounded-full px-4 py-1.5 transition-colors ${
                      active
                        ? isDark
                          ? "bg-[#262626] text-white"
                          : "bg-white text-[#0A0A0A]"
                        : isDark
                          ? "hover:bg-[#222222] hover:text-white"
                          : "hover:bg-white hover:text-[#0A0A0A]"
                    }`}
                  >
                    <span>{label}</span>
                    <ChevronDown
                      className={`h-3.5 w-3.5 transition-transform duration-150 ${
                        active ? "rotate-180" : ""
                      }`}
                      strokeWidth={1.75}
                    />
                  </button>
                </div>
              );
            })}

            <Link
              href="/#pricing"
              onMouseEnter={() => setOpenMenu(null)}
              className={`rounded-full px-4 py-1.5 transition-colors ${
                isDark
                  ? "hover:bg-[#222222] hover:text-white"
                  : "hover:bg-white hover:text-[#0A0A0A]"
              }`}
            >
              Pricing
            </Link>

            <div
              onMouseEnter={() => openDropdown("resources")}
              onMouseLeave={scheduleClose}
            >
              <button
                type="button"
                aria-expanded={openMenu === "resources"}
                onClick={() =>
                  setOpenMenu(openMenu === "resources" ? null : "resources")
                }
                className={`inline-flex cursor-pointer items-center gap-1 rounded-full px-4 py-1.5 transition-colors ${
                  openMenu === "resources"
                    ? isDark
                      ? "bg-[#262626] text-white"
                      : "bg-white text-[#0A0A0A]"
                    : isDark
                      ? "hover:bg-[#222222] hover:text-white"
                      : "hover:bg-white hover:text-[#0A0A0A]"
                }`}
              >
                <span>Resources</span>
                <ChevronDown
                  className={`h-3.5 w-3.5 transition-transform duration-150 ${
                    openMenu === "resources" ? "rotate-180" : ""
                  }`}
                  strokeWidth={1.75}
                />
              </button>
            </div>

            <Link
              href="/partners"
              onMouseEnter={() => setOpenMenu(null)}
              className={`rounded-full px-4 py-1.5 transition-colors ${
                isDark
                  ? "hover:bg-[#222222] hover:text-white"
                  : "hover:bg-white hover:text-[#0A0A0A]"
              }`}
            >
              Partners
            </Link>
          </nav>

          {/* Interactive Floating Apple-Rounded Dropdown Panel */}
          {openMenu && (
            <div
              onMouseEnter={() => openDropdown(openMenu)}
              onMouseLeave={scheduleClose}
              className={`absolute left-1/2 top-[calc(100%+10px)] w-[420px] -translate-x-1/2 rounded-[24px] border p-2.5 shadow-2xl ${
                isDark
                  ? "border-[#2A2A2A] bg-[#141414] text-white shadow-black/70"
                  : "border-[#E4E4E7] bg-white text-[#0A0A0A] shadow-black/15"
              }`}
            >
              <div className="space-y-1">
                {DROPDOWNS[openMenu].map((item) => {
                  const className = `block rounded-2xl px-4 py-3 transition-colors ${
                    isDark ? "hover:bg-[#202020]" : "hover:bg-[#F5F5F4]"
                  }`;
                  const inner = (
                    <>
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-[13.5px] font-medium">
                          {item.label}
                        </span>
                        {item.tag && (
                          <span className="rounded-full bg-[#10B981]/15 px-2.5 py-0.5 text-[10.5px] font-semibold text-[#10B981]">
                            {item.tag}
                          </span>
                        )}
                      </div>
                      <p
                        className={`mt-0.5 text-[12.5px] leading-snug ${
                          isDark ? "text-[#8C8C8C]" : "text-[#52525B]"
                        }`}
                      >
                        {item.desc}
                      </p>
                    </>
                  );

                  return item.external ? (
                    <a
                      key={item.label}
                      href={item.href}
                      target="_blank"
                      rel="noreferrer"
                      onClick={() => setOpenMenu(null)}
                      className={className}
                    >
                      {inner}
                    </a>
                  ) : (
                    <Link
                      key={item.label}
                      href={item.href}
                      onClick={() => setOpenMenu(null)}
                      className={className}
                    >
                      {inner}
                    </Link>
                  );
                })}
              </div>
            </div>
          )}
        </div>

        {/* Desktop Pill Actions */}
        <div className="hidden items-center gap-2.5 lg:flex">
          {user ? (
            <Link
              href="/dashboard"
              className={`inline-flex h-10 items-center justify-center rounded-full border px-5 text-[13px] font-semibold tracking-[-0.01em] transition-colors ${
                isDark
                  ? "border-white bg-white text-[#0A0A0A] hover:bg-[#E5E5E5]"
                  : "border-[#0A0A0A] bg-[#0A0A0A] text-white hover:bg-[#262626]"
              }`}
            >
              Open Workspace
            </Link>
          ) : (
            <>
              <Link
                href="/login"
                className={`inline-flex h-10 items-center justify-center rounded-full px-4 text-[13.5px] font-medium transition-colors ${
                  isDark
                    ? "text-[#D4D4D4] hover:bg-[#1A1A1A] hover:text-white"
                    : "text-[#0A0A0A] hover:bg-[#F3F3F1]"
                }`}
              >
                Sign in
              </Link>
              <Link
                href="/signup"
                className={`inline-flex h-10 items-center justify-center rounded-full border px-5 text-[13.5px] font-semibold transition-colors ${
                  isDark
                    ? "border-white bg-white text-[#0A0A0A] hover:bg-[#E5E5E5]"
                    : "border-[#0A0A0A] bg-[#0A0A0A] text-white hover:bg-[#262626]"
                }`}
              >
                Start free audit
              </Link>
            </>
          )}
        </div>

        {/* Mobile menu trigger */}
        <div className="flex items-center gap-2 lg:hidden">
          <Link
            href={user ? "/dashboard" : "/login"}
            className={`inline-flex h-9 items-center justify-center rounded-full border px-4 text-[12.5px] font-medium ${
              isDark
                ? "border-white bg-white text-[#0A0A0A]"
                : "border-[#0A0A0A] bg-[#0A0A0A] text-white"
            }`}
          >
            {user ? "Workspace" : "Sign in"}
          </Link>
          <button
            type="button"
            aria-label={mobileOpen ? "Close navigation menu" : "Open navigation menu"}
            aria-expanded={mobileOpen}
            onClick={() => setMobileOpen((v) => !v)}
            className={`inline-flex h-9 w-9 cursor-pointer items-center justify-center rounded-full border ${
              isDark
                ? "border-[#333333] bg-[#141414] text-white"
                : "border-[#D4D4D8] bg-white text-[#0A0A0A]"
            }`}
          >
            {mobileOpen ? (
              <X className="h-4 w-4" strokeWidth={1.75} />
            ) : (
              <Menu className="h-4 w-4" strokeWidth={1.75} />
            )}
          </button>
        </div>
      </div>

      {/* Rounded Mobile Drawer */}
      {mobileOpen && (
        <div className="px-4 pb-5 pt-2 lg:hidden">
          <div
            className={`rounded-[24px] border p-5 ${
              isDark
                ? "border-[#262626] bg-[#141414] text-white"
                : "border-[#E4E4E7] bg-white text-[#0A0A0A]"
            }`}
          >
            <nav
              className={`flex flex-col divide-y font-display text-[17px] font-medium ${
                isDark ? "divide-[#222222]" : "divide-[#E4E4E7]"
              }`}
            >
              {[
                { href: "/#cases", label: "Bugs We Catch" },
                { href: "/#pipeline", label: "How It Works" },
                { href: "/#security", label: "Security & Privacy" },
                { href: "/#pricing", label: "Pricing" },
                { href: "/docs", label: "Fix Playbook" },
                { href: "/partners", label: "Partners (35%)" },
                { href: "/support", label: "Engineering Support" },
              ].map((item) => (
                <Link
                  key={item.href}
                  href={item.href}
                  onClick={() => setMobileOpen(false)}
                  className="py-3 transition-opacity hover:opacity-70"
                >
                  {item.label}
                </Link>
              ))}
              <a
                href={CHROME_WEB_STORE_URL}
                target="_blank"
                rel="noreferrer"
                onClick={() => setMobileOpen(false)}
                className="py-3 transition-opacity hover:opacity-70"
              >
                Chrome Extension (Free) ↗
              </a>
            </nav>
            {!user && (
              <div
                className={`mt-4 grid grid-cols-2 gap-2.5 border-t pt-4 ${
                  isDark ? "border-[#222222]" : "border-[#E4E4E7]"
                }`}
              >
                <Link
                  href="/login"
                  onClick={() => setMobileOpen(false)}
                  className={`inline-flex h-10 items-center justify-center rounded-full border text-[13px] font-medium ${
                    isDark
                      ? "border-[#333333] bg-[#0A0A0A] text-white"
                      : "border-[#D4D4D8] bg-white text-[#0A0A0A]"
                  }`}
                >
                  Sign in
                </Link>
                <Link
                  href="/signup"
                  onClick={() => setMobileOpen(false)}
                  className={`inline-flex h-10 items-center justify-center rounded-full border text-[13px] font-semibold ${
                    isDark
                      ? "border-white bg-white text-[#0A0A0A]"
                      : "border-[#0A0A0A] bg-[#0A0A0A] text-white"
                  }`}
                >
                  Start free audit
                </Link>
              </div>
            )}
          </div>
        </div>
      )}
    </header>
  );
}
