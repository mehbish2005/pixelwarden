import Link from "next/link";
import { Navbar } from "@/components/Navbar";
import { Footer } from "@/components/Footer";
import { ReportClient } from "@/components/ReportClient";
import { getCurrentUser, getScanRecord, toPublicScanDto } from "@/lib/data";

export default async function ReportPage(props: {
  params: Promise<{ id: string }>;
}) {
  const { id } = await props.params;
  const [scan, user] = await Promise.all([getScanRecord(id), getCurrentUser()]);
  const baselineScan =
    scan?.retest_of_scan_id ? await getScanRecord(scan.retest_of_scan_id) : null;
  const safeScan = scan ? toPublicScanDto(scan, user?.id) : null;
  const safeBaseline = baselineScan ? toPublicScanDto(baselineScan, user?.id) : null;

  return (
    <div className="min-h-screen bg-white text-[#0A0A0A]">
      <Navbar user={user} theme="dark" />
      <main>
        {!safeScan ? (
          <div className="mx-auto max-w-[680px] px-6 py-28 text-center">
            <p className="font-mono text-[11px] uppercase tracking-[0.12em] text-[#737373]">
              404 · REPORT NOT FOUND
            </p>
            <h1 className="mt-3 font-display text-[32px] font-medium tracking-[-0.025em] text-[#0A0A0A]">
              We could not locate that diagnostic report.
            </h1>
            <p className="mt-3 text-[14px] text-[#52525B]">
              Run a fresh live storefront audit from the homepage to generate a
              new shareable diagnostic link.
            </p>
            <div className="mt-7">
              <Link
                href="/#audit"
                className="inline-flex h-11 items-center rounded-full border border-[#0A0A0A] bg-[#0A0A0A] px-6 text-[13px] font-medium text-white transition-colors hover:bg-[#262626]"
              >
                Run new live audit
              </Link>
            </div>
          </div>
        ) : (
          <ReportClient
            initialScan={safeScan}
            initialBaselineScan={safeBaseline}
            user={user}
          />
        )}
      </main>
      <Footer />
    </div>
  );
}
