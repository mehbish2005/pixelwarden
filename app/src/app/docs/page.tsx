import Link from "next/link";
import { ArrowUpRight } from "lucide-react";
import { Navbar } from "@/components/Navbar";
import { Footer } from "@/components/Footer";
import { QuickScanForm } from "@/components/QuickScanForm";
import { BUG_PLAYBOOK } from "@/lib/bug-playbook";
import { getCurrentUser } from "@/lib/data";

export default async function DocsPage() {
  const user = await getCurrentUser();

  return (
    <div className="min-h-screen bg-[#F3F3F1] text-[#0A0A0A]">
      <Navbar user={user} theme="dark" />

      <section className="border-b border-[#1F1F1F] bg-[#0A0A0A] text-white">
        <div className="mx-auto max-w-[1180px] px-6 py-16 sm:py-20">
          <div className="max-w-[760px]">
            <p className="text-[13.5px] font-medium text-[#A3A3A3]">
              Documentation &amp; fix playbook
            </p>
            <h1 className="mt-4 font-display text-[38px] font-medium leading-[1.06] tracking-[-0.03em] text-white sm:text-[52px]">
              How to fix the 10 most expensive ecommerce tracking bugs.
            </h1>
            <p className="mt-5 text-[15px] leading-[1.68] text-[#A3A3A3]">
              Direct engineering instructions for resolving GA4, Meta Pixel,
              CAPI event_id, Shopify Customer Events, Checkout Extensibility,
              and Consent Mode v2 failures detected by PixelWarden.
            </p>
            <div className="mt-7 max-w-[520px]">
              <QuickScanForm buttonLabel="Test your store live" />
            </div>
          </div>
        </div>
      </section>

      <main className="mx-auto max-w-[1180px] px-6 py-16">
        <div className="grid grid-cols-1 gap-10 lg:grid-cols-12">
          <aside className="lg:col-span-3">
            <div className="sticky top-24 space-y-5">
              <div className="rounded-[24px] border border-[#E4E4E7] bg-white p-5">
                <div className="font-mono text-[10px] uppercase tracking-[0.12em] text-[#737373]">
                  BUG REFERENCE
                </div>
                <nav className="mt-3 flex flex-col space-y-2 font-mono text-[12px]">
                  {BUG_PLAYBOOK.map((guide) => (
                    <a
                      key={guide.slug}
                      href={`#${guide.slug}`}
                      className="rounded-xl px-2.5 py-1.5 text-[#52525B] transition-colors hover:bg-[#F3F3F1] hover:text-[#0A0A0A]"
                    >
                      {guide.code}
                    </a>
                  ))}
                </nav>
              </div>

              <div className="rounded-[24px] bg-[#0A0A0A] p-5 text-white">
                <div className="font-display text-[16px] font-medium text-white">
                  Need help debugging a live store?
                </div>
                <p className="mt-1.5 text-[12.5px] leading-relaxed text-[#A3A3A3]">
                  Send our engineering support team your report URL and GTM
                  setup details.
                </p>
                <Link
                  href="/support"
                  className="mt-4 inline-flex rounded-full bg-white px-4 py-2 text-[12px] font-semibold text-[#0A0A0A] hover:bg-[#E5E5E5]"
                >
                  Open support ticket
                </Link>
              </div>
            </div>
          </aside>

          <div className="space-y-8 lg:col-span-9">
            {BUG_PLAYBOOK.map((guide) => (
              <article
                key={guide.slug}
                id={guide.slug}
                className="scroll-mt-24 overflow-hidden rounded-[28px] border border-[#E4E4E7] bg-white"
              >
                <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[#E4E4E7] bg-[#FAFAFA] px-7 py-5">
                  <div>
                    <span className="font-mono text-[10px] uppercase tracking-[0.12em] text-[#737373]">
                      {guide.category}
                    </span>
                    <h2 className="mt-1 font-display text-[22px] font-medium tracking-[-0.02em] text-[#0A0A0A]">
                      {guide.title}
                    </h2>
                  </div>
                  <div className="flex items-center gap-2.5">
                    <Link
                      href={`/docs/${guide.slug}`}
                      className="inline-flex items-center gap-1 rounded-full border border-[#D4D4D8] bg-white px-3 py-1 font-mono text-[10px] font-medium text-[#0A0A0A] transition-colors hover:border-[#0A0A0A]"
                    >
                      <span>Dedicated guide</span>
                      <ArrowUpRight className="h-3 w-3" />
                    </Link>
                    <span className="rounded-full bg-[#0A0A0A] px-3 py-1 font-mono text-[10px] uppercase tracking-[0.06em] text-white">
                      {guide.code}
                    </span>
                  </div>
                </div>

                <div className="p-7">
                  <p className="text-[14.5px] font-medium leading-relaxed text-[#0A0A0A]">
                    {guide.shortImpact}
                  </p>
                  <p className="mt-3 text-[13.5px] leading-relaxed text-[#52525B]">
                    {guide.whyItCostsMoney}
                  </p>

                  <h3 className="mt-6 font-mono text-[10px] uppercase tracking-[0.12em] text-[#737373]">
                    RESOLUTION CHECKLIST
                  </h3>
                  <ol className="mt-3 list-decimal space-y-2 pl-5 text-[14px] leading-relaxed text-[#0A0A0A]">
                    {guide.fixSteps.map((step, i) => (
                      <li key={i}>{step}</li>
                    ))}
                  </ol>

                  <h3 className="mt-6 font-mono text-[10px] uppercase tracking-[0.12em] text-[#737373]">
                    REFERENCE PATTERN
                  </h3>
                  <pre className="mt-2.5 overflow-x-auto rounded-[20px] border border-[#222222] bg-[#0A0A0A] p-5 font-mono text-[12px] leading-6 text-[#E5E5E5]">
                    <code>{guide.codeSnippet}</code>
                  </pre>
                </div>
              </article>
            ))}
          </div>
        </div>
      </main>

      <Footer />
    </div>
  );
}
