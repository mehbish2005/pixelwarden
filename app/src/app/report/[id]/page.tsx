import Link from "next/link";
import { Navbar } from "@/components/Navbar";
import { Footer } from "@/components/Footer";
import { ReportClient } from "@/components/ReportClient";
import {
  canAccessBaselineForRetest,
  canAccessScanReport,
  createReportShareToken,
  getCurrentUser,
  getScanRecord,
  isScanPrivateReport,
  toPublicScanDto,
} from "@/lib/data";

export default async function ReportPage(props: {
  params: Promise<{ id: string }>;
  searchParams: Promise<{ share?: string }>;
}) {
  const [{ id }, search] = await Promise.all([props.params, props.searchParams]);
  const shareToken = typeof search?.share === "string" ? search.share : null;
  const [scan, user] = await Promise.all([getScanRecord(id), getCurrentUser()]);
  const isPrivateBlocked = Boolean(
    scan && !canAccessScanReport(scan, user?.id, shareToken)
  );
  const rawBaselineScan =
    scan && !isPrivateBlocked && scan.retest_of_scan_id
      ? await getScanRecord(scan.retest_of_scan_id)
      : null;
  const baselineScan =
    scan &&
    rawBaselineScan &&
    canAccessBaselineForRetest(scan, rawBaselineScan, user?.id, shareToken)
      ? rawBaselineScan
      : null;
  const safeScan = scan && !isPrivateBlocked ? toPublicScanDto(scan, user?.id) : null;
  const safeBaseline = baselineScan ? toPublicScanDto(baselineScan, user?.id) : null;
  const ownerShareToken =
    scan &&
    user &&
    scan.user_id === user.id &&
    isScanPrivateReport(scan)
      ? createReportShareToken(scan.id)
      : null;

  return (
    <div className="min-h-screen bg-white text-[#0A0A0A]">
      <Navbar user={user} theme="dark" />
      <main>
        {isPrivateBlocked ? (
          <div className="mx-auto max-w-[680px] px-6 py-28 text-center">
            <p className="font-mono text-[11px] uppercase tracking-[0.12em] text-[#737373]">
              403 · PRIVATE WORKSPACE REPORT
            </p>
            <h1 className="mt-3 font-display text-[32px] font-medium tracking-[-0.025em] text-[#0A0A0A]">
              Sign in to view this monitored or draft preview report.
            </h1>
            <p className="mt-3 text-[14px] text-[#52525B]">
              Monitored store audits and draft Shopify theme preview reports are
              private by default. Sign in as the workspace owner or ask the team
              for an authorized share link.
            </p>
            <div className="mt-7 flex items-center justify-center gap-3">
              <Link
                href={`/login?next=${encodeURIComponent(`/report/${id}`)}`}
                className="inline-flex h-11 items-center rounded-full border border-[#0A0A0A] bg-[#0A0A0A] px-6 text-[13px] font-medium text-white transition-colors hover:bg-[#262626]"
              >
                Sign in to view
              </Link>
              <Link
                href="/#audit"
                className="inline-flex h-11 items-center rounded-full border border-[#E5E7EB] px-6 text-[13px] font-medium text-[#0A0A0A] transition-colors hover:bg-[#F9FAFB]"
              >
                Run public audit
              </Link>
            </div>
          </div>
        ) : !safeScan ? (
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
            shareToken={shareToken}
            ownerShareToken={ownerShareToken}
          />
        )}
      </main>
      <Footer />
    </div>
  );
}
