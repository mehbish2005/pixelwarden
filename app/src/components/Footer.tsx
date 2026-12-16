import Link from "next/link";
import { BrandMark } from "./BrandMark";
import { CHROME_WEB_STORE_URL } from "@/lib/types";

export function Footer() {
  return (
    <footer className="border-t border-[#1F1F1F] bg-[#0A0A0A] text-white">
      <div className="mx-auto max-w-[1280px] px-4 py-16 sm:px-8">
        <div className="grid grid-cols-1 gap-12 md:grid-cols-12">
          <div className="md:col-span-5">
            <BrandMark tone="light" size="md" animated={false} />
            <p className="mt-5 max-w-[360px] text-[14px] leading-relaxed text-[#A3A3A3]">
              External headless browser verification for Shopify, WooCommerce,
              BigCommerce, Magento, and headless storefronts. Zero script
              overhead. Zero shopper PII collected.
            </p>
            <p className="mt-5 text-[12.5px] text-[#737373]">
              Direct engineering SLAs: 1h Scale · 4h Agency · 12h Starter
            </p>
          </div>

          <div className="md:col-span-2">
            <h3 className="text-[12.5px] font-medium text-[#737373]">
              Platform
            </h3>
            <ul className="mt-4 space-y-2.5 text-[13.5px] text-[#D4D4D4]">
              <li>
                <Link href="/#audit" className="hover:text-white">
                  Free Live Audit
                </Link>
              </li>
              <li>
                <Link href="/#cases" className="hover:text-white">
                  Failure Index
                </Link>
              </li>
              <li>
                <Link href="/#pipeline" className="hover:text-white">
                  Verification Pipeline
                </Link>
              </li>
              <li>
                <Link href="/#pricing" className="hover:text-white">
                  Plans &amp; Pricing
                </Link>
              </li>
              <li>
                <Link href="/dashboard" className="hover:text-white">
                  Client Workspace
                </Link>
              </li>
              <li>
                <a
                  href={CHROME_WEB_STORE_URL}
                  target="_blank"
                  rel="noreferrer"
                  className="hover:text-white"
                >
                  Chrome Extension ↗
                </a>
              </li>
            </ul>
          </div>

          <div className="md:col-span-2">
            <h3 className="text-[12.5px] font-medium text-[#737373]">
              Resources
            </h3>
            <ul className="mt-4 space-y-2.5 text-[13.5px] text-[#D4D4D4]">
              <li>
                <Link href="/docs" className="hover:text-white">
                  Fix Playbook
                </Link>
              </li>
              <li>
                <Link href="/report/sample-meta-dup" className="hover:text-white">
                  Sample Report
                </Link>
              </li>
              <li>
                <Link href="/partners" className="hover:text-white">
                  Partner Program (35%)
                </Link>
              </li>
              <li>
                <Link href="/support" className="hover:text-white">
                  Engineering Support
                </Link>
              </li>
            </ul>
          </div>

          <div className="md:col-span-3">
            <h3 className="text-[12.5px] font-medium text-[#737373]">
              Governance &amp; Legal
            </h3>
            <ul className="mt-4 space-y-2.5 text-[13.5px] text-[#D4D4D4]">
              <li>
                <Link href="/privacy" className="hover:text-white">
                  Privacy &amp; Zero-PII Policy
                </Link>
              </li>
              <li>
                <Link href="/terms" className="hover:text-white">
                  Terms of Service
                </Link>
              </li>
              <li>
                <Link href="/support" className="hover:text-white">
                  Open Support Ticket
                </Link>
              </li>
            </ul>
          </div>
        </div>

        <div className="mt-14 flex flex-col items-start justify-between gap-4 border-t border-[#1F1F1F] pt-6 text-[12px] text-[#737373] sm:flex-row sm:items-center">
          <span>© {new Date().getFullYear()} PixelWarden. All rights reserved.</span>
          <span className="font-mono text-[11px]">Telemetry Core v2.1</span>
        </div>
      </div>
    </footer>
  );
}
