import Link from "next/link";
import { Navbar } from "@/components/Navbar";
import { Footer } from "@/components/Footer";
import { getCurrentUser } from "@/lib/data";

export default async function PrivacyPage() {
  const user = await getCurrentUser();

  return (
    <div className="min-h-screen bg-white text-[#0A0A0A]">
      <Navbar user={user} theme="dark" />

      <section className="border-b border-[#222222] bg-[#0A0A0A] text-white">
        <div className="mx-auto max-w-[860px] px-6 py-16">
          <p className="text-[13.5px] font-medium text-[#A3A3A3]">
            Legal &amp; data governance
          </p>
          <h1 className="mt-4 font-display text-[38px] font-medium tracking-[-0.03em] text-white sm:text-[46px]">
            Privacy Policy
          </h1>
          <p className="mt-2 font-mono text-[12px] text-[#737373]">
            Last updated: December 12, 2026
          </p>
        </div>
      </section>

      <main className="mx-auto max-w-[860px] px-6 py-16">
        <div className="space-y-9 text-[15px] leading-[1.75] text-[#52525B]">
          <section>
            <h2 className="font-display text-[20px] font-medium text-[#0A0A0A]">
              1. Zero Shopper PII Collection
            </h2>
            <p className="mt-2.5">
              PixelWarden audits public ecommerce storefronts (Shopify,
              WooCommerce, BigCommerce, Magento, and headless sites) externally
              using isolated, synthetic headless browser sessions. We never
              install storefront tracking scripts, never connect to your store
              Admin API, and never collect, process, or store personal
              information belonging to your store&apos;s shoppers.
            </p>
          </section>

          <section>
            <h2 className="font-display text-[20px] font-medium text-[#0A0A0A]">
              2. Account & Workspace Data We Store
            </h2>
            <p className="mt-2.5">
              When you create a PixelWarden account via Google OAuth 2.0 or
              email and password, we store your email address, optional name and
              company label, monitored store domains, alert recipient emails,
              and captured technical telemetry logs (GA4, Meta Pixel, and
              dataLayer network diagnostics). Passwords are stored exclusively as
              salted, one-way cryptographic hashes and are never accessible in
              plain text.
            </p>
          </section>

          <section>
            <h2 className="font-display text-[20px] font-medium text-[#0A0A0A]">
              3. Payment Processing
            </h2>
            <p className="mt-2.5">
              All subscription payments are processed securely by Razorpay
              International. PixelWarden never receives, transmits, or stores
              credit card numbers or banking credentials on our servers. We
              store only non-sensitive subscription identifiers and active plan
              entitlement status.
            </p>
          </section>

          <section>
            <h2 className="font-display text-[20px] font-medium text-[#0A0A0A]">
              4. Multi-Tenant Isolation & Deletion Rights
            </h2>
            <p className="mt-2.5">
              Workspace records are isolated via PostgreSQL Row-Level Security
              so no customer can view or alter another organization&apos;s
              monitored stores or support history. You may request complete
              account and data deletion at any time via{" "}
              <Link
                href="/support"
                className="font-medium text-[#0A0A0A] underline underline-offset-4 hover:text-[#52525B]"
              >
                PixelWarden Support
              </Link>
              .
            </p>
          </section>
        </div>
      </main>

      <Footer />
    </div>
  );
}
