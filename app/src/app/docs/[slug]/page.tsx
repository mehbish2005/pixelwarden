import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { ArrowLeft, ArrowUpRight } from "lucide-react";
import { Navbar } from "@/components/Navbar";
import { Footer } from "@/components/Footer";
import { QuickScanForm } from "@/components/QuickScanForm";
import { BUG_PLAYBOOK } from "@/lib/bug-playbook";
import { getCurrentUser } from "@/lib/data";

export function generateStaticParams() {
  return BUG_PLAYBOOK.map((guide) => ({ slug: guide.slug }));
}

export async function generateMetadata(props: {
  params: Promise<{ slug: string }>;
}): Promise<Metadata> {
  const { slug } = await props.params;
  const guide = BUG_PLAYBOOK.find((g) => g.slug === slug);
  if (!guide) {
    return { title: "Tracking Bug Guide — PixelWarden" };
  }
  return {
    title: `${guide.title} | PixelWarden Tracking Playbook`,
    description: `${guide.shortImpact} Step-by-step remediation checklist and live Shopify/ecommerce browser audit.`,
  };
}

export default async function DocGuidePage(props: {
  params: Promise<{ slug: string }>;
}) {
  const [{ slug }, user] = await Promise.all([props.params, getCurrentUser()]);
  const guide = BUG_PLAYBOOK.find((g) => g.slug === slug);
  if (!guide) {
    notFound();
  }

  const related = BUG_PLAYBOOK.filter((g) => g.slug !== guide.slug).slice(0, 4);

  return (
    <div className="min-h-screen bg-[#F3F3F1] text-[#0A0A0A]">
      <Navbar user={user} theme="dark" />

      <section className="border-b border-[#1F1F1F] bg-[#0A0A0A] text-white">
        <div className="mx-auto max-w-[1040px] px-6 py-14 sm:py-18">
          <Link
            href="/docs"
            className="inline-flex items-center gap-1.5 font-mono text-[11.5px] text-[#A3A3A3] transition-colors hover:text-white"
          >
            <ArrowLeft className="h-3.5 w-3.5" />
            <span>Back to all 10 fix guides</span>
          </Link>

          <div className="mt-5 flex flex-wrap items-center gap-2.5">
            <span className="rounded-full border border-[#333333] bg-[#141414] px-3 py-1 font-mono text-[10.5px] uppercase tracking-[0.08em] text-[#10B981]">
              {guide.category}
            </span>
            <span className="rounded-full bg-[#1C1C1C] px-3 py-1 font-mono text-[10.5px] uppercase tracking-[0.06em] text-[#D4D4D4]">
              {guide.code}
            </span>
          </div>

          <h1 className="mt-4 font-display text-[32px] font-medium leading-[1.08] tracking-[-0.03em] text-white sm:text-[46px]">
            {guide.title}
          </h1>
          <p className="mt-4 max-w-[740px] text-[15.5px] leading-[1.68] text-[#A3A3A3]">
            {guide.shortImpact}
          </p>
        </div>
      </section>

      <main className="mx-auto max-w-[1040px] px-6 py-14">
        <div className="grid grid-cols-1 gap-8 lg:grid-cols-12">
          <article className="space-y-7 lg:col-span-8">
            <div className="rounded-[28px] border border-[#E4E4E7] bg-white p-7 sm:p-8">
              <div className="font-mono text-[10.5px] uppercase tracking-[0.1em] text-[#737373]">
                WHY THIS BREAKS ROAS &amp; ATTRIBUTION
              </div>
              <p className="mt-3 text-[15px] leading-[1.72] text-[#0A0A0A]">
                {guide.whyItCostsMoney}
              </p>

              <h2 className="mt-8 font-mono text-[10.5px] uppercase tracking-[0.1em] text-[#737373]">
                STEP-BY-STEP REMEDIATION CHECKLIST
              </h2>
              <ol className="mt-3 list-decimal space-y-2.5 pl-5 text-[14.5px] leading-[1.68] text-[#0A0A0A]">
                {guide.fixSteps.map((step, idx) => (
                  <li key={idx}>{step}</li>
                ))}
              </ol>

              <h2 className="mt-8 font-mono text-[10.5px] uppercase tracking-[0.1em] text-[#737373]">
                WORKING CODE PATTERN
              </h2>
              <pre className="mt-3 overflow-x-auto rounded-[20px] border border-[#222222] bg-[#0A0A0A] p-5 font-mono text-[12px] leading-6 text-[#E5E5E5]">
                <code>{guide.codeSnippet}</code>
              </pre>
            </div>
          </article>

          <aside className="space-y-5 lg:col-span-4">
            <div className="rounded-[26px] border border-[#222222] bg-[#0A0A0A] p-6 text-white">
              <div className="font-mono text-[10px] uppercase tracking-[0.12em] text-[#10B981]">
                TEST YOUR LIVE STORE NOW
              </div>
              <h2 className="mt-2 font-display text-[20px] font-medium leading-snug text-white">
                Check if {guide.code} is happening on your storefront.
              </h2>
              <p className="mt-2 text-[13px] leading-relaxed text-[#A3A3A3]">
                Launches external Chromium across Homepage, Consent Banner, Product Page, Cart mutation, and Checkout initiation. Zero theme code required.
              </p>
              <div className="mt-4">
                <QuickScanForm buttonLabel="Audit free" />
              </div>
            </div>

            <div className="rounded-[26px] border border-[#E4E4E7] bg-white p-6">
              <div className="font-mono text-[10px] uppercase tracking-[0.12em] text-[#737373]">
                RELATED GUIDES
              </div>
              <ul className="mt-3 space-y-2.5">
                {related.map((item) => (
                  <li key={item.slug}>
                    <Link
                      href={`/docs/${item.slug}`}
                      className="group flex items-start justify-between gap-2 rounded-xl border border-[#F0F0F0] bg-[#FAFAFA] px-3.5 py-2.5 text-[12.5px] font-medium text-[#0A0A0A] transition-colors hover:border-[#0A0A0A]"
                    >
                      <span>{item.title}</span>
                      <ArrowUpRight className="mt-0.5 h-3.5 w-3.5 shrink-0 text-[#737373] group-hover:text-[#0A0A0A]" />
                    </Link>
                  </li>
                ))}
              </ul>
            </div>
          </aside>
        </div>
      </main>

      <Footer />
    </div>
  );
}
