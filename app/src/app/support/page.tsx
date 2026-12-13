import Link from "next/link";
import { Navbar } from "@/components/Navbar";
import { Footer } from "@/components/Footer";
import { SupportTicketForm } from "@/components/SupportTicketForm";
import { getCurrentUser } from "@/lib/data";

export default async function SupportPage() {
  const user = await getCurrentUser();

  return (
    <div className="min-h-screen bg-[#F3F3F1] text-[#0A0A0A]">
      <Navbar user={user} theme="dark" />

      <section className="border-b border-[#1F1F1F] bg-[#0A0A0A] text-white">
        <div className="mx-auto max-w-[1140px] px-6 py-16 sm:py-20">
          <div className="max-w-[720px]">
            <p className="text-[13.5px] font-medium text-[#A3A3A3]">
              Customer care &amp; technical support
            </p>
            <h1 className="mt-4 font-display text-[38px] font-medium leading-[1.06] tracking-[-0.03em] text-white sm:text-[52px]">
              Direct engineering support, never scripted bots.
            </h1>
            <p className="mt-5 text-[15px] leading-[1.68] text-[#A3A3A3]">
              Every ticket routes directly to the engineering team behind the
              scanner with your plan tier and report metadata attached.
            </p>
          </div>
        </div>
      </section>

      <main className="mx-auto max-w-[1140px] px-6 py-14">
        <div className="grid grid-cols-1 gap-8 lg:grid-cols-12">
          <div className="space-y-5 lg:col-span-5">
            <div className="overflow-hidden rounded-[28px] border border-[#E4E4E7] bg-white">
              <div className="bg-[#0A0A0A] px-6 py-4 font-mono text-[10.5px] uppercase tracking-[0.12em] text-white">
                GUARANTEED RESPONSE SLAS
              </div>
              <div className="divide-y divide-[#E4E4E7] text-[13.5px]">
                <div className="flex items-center justify-between px-6 py-4">
                  <span className="font-medium text-[#0A0A0A]">
                    Scale Plan ($299/mo)
                  </span>
                  <span className="rounded-full bg-[#0A0A0A] px-3 py-0.5 font-mono text-[11px] text-white">
                    Under 1 hour
                  </span>
                </div>
                <div className="flex items-center justify-between px-6 py-4">
                  <span className="font-medium text-[#0A0A0A]">
                    Agency Plan ($99/mo)
                  </span>
                  <span className="font-mono font-medium text-[#0A0A0A]">
                    Under 4 hours
                  </span>
                </div>
                <div className="flex items-center justify-between px-6 py-4">
                  <span className="font-medium text-[#0A0A0A]">
                    Starter Plan ($49/mo)
                  </span>
                  <span className="font-mono text-[#0A0A0A]">Under 12 hours</span>
                </div>
                <div className="flex items-center justify-between px-6 py-4">
                  <span className="font-medium text-[#0A0A0A]">
                    Free Audits & Inquiries
                  </span>
                  <span className="font-mono text-[#737373]">Under 48 hours</span>
                </div>
              </div>
            </div>

            <div className="rounded-[24px] border border-[#E4E4E7] bg-white p-6 text-[13.5px] leading-relaxed text-[#52525B]">
              Looking for immediate code fixes for duplicate Meta AddToCart,
              GA4 pageviews, or Consent Mode v2?{" "}
              <Link
                href="/docs"
                className="font-medium text-[#0A0A0A] underline underline-offset-4 hover:text-[#52525B]"
              >
                Browse the Tracking Fix Playbook
              </Link>
              .
            </div>
          </div>

          <div className="rounded-[28px] border border-[#E4E4E7] bg-white p-8 lg:col-span-7">
            <h2 className="font-display text-[24px] font-medium text-[#0A0A0A]">
              Open a support ticket
            </h2>
            <p className="mt-1.5 text-[13px] text-[#737373]">
              {user
                ? `Signed in as ${user.email} (${user.plan_tier.toUpperCase()} tier)`
                : "Include your report link or storefront domain for fastest diagnosis."}
            </p>
            <div className="mt-6">
              <SupportTicketForm user={user} />
            </div>
          </div>
        </div>
      </main>

      <Footer />
    </div>
  );
}
