import crypto from "node:crypto";
import { NextResponse } from "next/server";
import {
  consolidateAndEnrichBugs,
  evaluateBaselineDrift,
  evaluateScanCoverage,
} from "@/lib/diagnostics";
import {
  areRevisionsEqual,
  attachScanProofPng,
  commitStoreAlertDelivery,
  getMonitoredStoreById,
  getScanRecord,
  isScanPrivateReport,
  persistProofPngFromBase64,
  recordScanProofStatus,
  updateScanRecord,
} from "@/lib/data";
import { sendTransactionalEmail } from "@/lib/mailer";
import type { ScanSummary, TelemetryBug } from "@/lib/types";

/**
 * Signed Webhook Receiver for GitHub Actions Chromium Scanner in production.
 * - Validates `x-pixelwarden-signature` via constant-time HMAC-SHA256
 * - Persists Proof Card PNG (Supabase Storage in cloud, .data/proofs locally)
 * - Consolidates & tiers findings (Critical vs Advisory) and evaluates honest coverage
 * - Sends Brevo alert email automatically when critical regressions occur on monitored stores
 */
export async function POST(req: Request) {
  const secret = process.env.SCANNER_WEBHOOK_SECRET;
  if (!secret) {
    return NextResponse.json(
      { error: "SCANNER_WEBHOOK_SECRET not configured." },
      { status: 500 }
    );
  }

  const rawBody = await req.text();
  const signature = req.headers.get("x-pixelwarden-signature") || "";
  const expected = crypto
    .createHmac("sha256", secret)
    .update(rawBody)
    .digest("hex");

  const sigBuf = Buffer.from(signature);
  const expBuf = Buffer.from(expected);
  if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) {
    return NextResponse.json({ error: "Invalid scanner signature." }, { status: 401 });
  }

  let payload: Record<string, unknown>;
  try {
    payload = JSON.parse(rawBody);
  } catch {
    return NextResponse.json({ error: "Invalid JSON payload." }, { status: 400 });
  }

  const scanId = String(payload.scanId || "").trim();
  if (!scanId) {
    return NextResponse.json({ error: "Missing scanId." }, { status: 400 });
  }

  const existing = await getScanRecord(scanId);
  const domain = String(payload.domain || existing?.domain || "");
  const storeId = payload.storeId ? String(payload.storeId) : existing?.store_id || null;

  // Phase 2 Async Proof PNG attachment (off the user's verdict critical path)
  // - Requires an already-accepted `completed` report revision (rejects orphan PNGs for unaccepted scans!)
  // - Write-once idempotent: duplicate proof callbacks preserve the FIRST accepted proof PNG!
  // - PNG failures are tracked independently and NEVER fail or erase an accepted scan report!
  if (payload.proofOnly === true) {
    if (!existing || existing.status !== "completed") {
      return NextResponse.json(
        {
          ok: false,
          proofOnly: true,
          proofAttached: false,
          reason: "report_not_completed",
        },
        { status: 409 }
      );
    }
    const expectedRevision = payload.completedAt ? String(payload.completedAt).trim() : "";
    if (
      expectedRevision &&
      existing.completed_at &&
      !areRevisionsEqual(expectedRevision, existing.completed_at)
    ) {
      return NextResponse.json(
        {
          ok: false,
          proofOnly: true,
          proofAttached: false,
          reason: "revision_mismatch",
          completedAt: existing.completed_at,
        },
        { status: 409 }
      );
    }
    if (payload.proofError) {
      const errText = String(payload.proofError).slice(0, 200);
      await recordScanProofStatus(scanId, { status: "failed", error: errText }).catch(() => {});
      return NextResponse.json({
        ok: true,
        proofOnly: true,
        proofAttached: Boolean(existing.proof_png_url),
        proofStatus: existing.proof_png_url ? "attached" : "failed",
        proofError: errText,
      });
    }
    // Preserve already-attached proof PNG on duplicate callbacks without overwriting storage or DB!
    if (existing.proof_png_url) {
      return NextResponse.json({
        ok: true,
        proofOnly: true,
        duplicate: true,
        proofAttached: true,
        proofPngUrl: `/api/proofs/${scanId}`,
        completedAt: existing.completed_at,
      });
    }
    let attachedUrl = payload.proofPngUrl ? String(payload.proofPngUrl) : null;
    if (
      !attachedUrl &&
      typeof payload.proofPngBase64 === "string" &&
      payload.proofPngBase64.length > 0
    ) {
      attachedUrl = await persistProofPngFromBase64(scanId, payload.proofPngBase64, {
        isPrivate: isScanPrivateReport(existing),
      });
    }
    let attached = false;
    if (attachedUrl) {
      const res = await attachScanProofPng(scanId, attachedUrl);
      attached = res.attached;
    }
    return NextResponse.json({
      ok: true,
      proofOnly: true,
      duplicate: Boolean(attachedUrl && !attached),
      proofAttached: Boolean(attachedUrl),
      proofPngUrl: attachedUrl ? `/api/proofs/${scanId}` : null,
      completedAt: existing.completed_at,
    });
  }

  const incomingStatus = String(payload.status || "completed") as
    | "completed"
    | "failed";

  // Atomic idempotency guard: once a scan is already `completed`, a late `failed` callback
  // OR a duplicate `completed` delivery MUST leave the accepted report, proof PNG & completed_at intact!
  if (existing?.status === "completed") {
    if (incomingStatus === "failed") {
      return NextResponse.json({
        ok: true,
        ignored: true,
        reason: "already_completed",
        status: "completed",
        proofPngUrl: existing.proof_png_url,
        completedAt: existing.completed_at,
      });
    }
    let preservedProofUrl = existing.proof_png_url || null;
    if (!preservedProofUrl) {
      let incomingProof = payload.proofPngUrl ? String(payload.proofPngUrl) : null;
      if (
        !incomingProof &&
        typeof payload.proofPngBase64 === "string" &&
        payload.proofPngBase64.length > 0
      ) {
        incomingProof = await persistProofPngFromBase64(scanId, payload.proofPngBase64, {
          isPrivate: isScanPrivateReport(existing),
        });
      }
      if (incomingProof) {
        await attachScanProofPng(scanId, incomingProof);
        preservedProofUrl = incomingProof;
      }
    }
    const existingCov = existing.summary
      ? evaluateScanCoverage({
          domain: existing.domain,
          status: "completed",
          summary: existing.summary,
          bugs: existing.bugs || [],
          bug_count: existing.bug_count,
        })
      : null;
    const existingCrit = (existing.bugs || []).filter((b) => b.severity !== "warning");
    return NextResponse.json({
      ok: true,
      duplicate: true,
      status: "completed",
      criticalCount: existingCrit.length,
      advisoryCount: (existing.bugs || []).length - existingCrit.length,
      verdict: existing.summary?.verdict || existingCov?.verdict || null,
      coverage: existingCov
        ? {
            verdict: existingCov.verdict,
            headline: existingCov.headline,
            explanation: existingCov.explanation,
            missingSteps: existingCov.missingSteps,
            checkoutInitiated: Boolean(existingCov.checkoutInitiated),
          }
        : null,
      finalCriticalBugs: existingCrit.map((b) => ({
        code: b.code,
        stage: b.stage,
        pixelId: b.pixelId || "",
        detail: b.detail,
        url: b.url,
      })),
      proofPngUrl: preservedProofUrl ? `/api/proofs/${scanId}` : null,
      completedAt: existing.completed_at,
      alertDecision: "none",
      alertSent: false,
    });
  }

  if (incomingStatus === "failed") {
    const failMeta = await updateScanRecord(scanId, {
      status: "failed",
      errorMessage:
        String(payload.errorMessage || "") ||
        "Remote browser scan failed or timed out.",
      storeId,
    });
    if (!failMeta.applied) {
      return NextResponse.json({ ok: true, ignored: true, reason: "already_completed", status: "completed" });
    }
    return NextResponse.json({ ok: true, status: "failed" });
  }

  const rawBugs = Array.isArray(payload.bugs) ? (payload.bugs as TelemetryBug[]) : [];
  const rawWarnings = Array.isArray(payload.warnings)
    ? (payload.warnings as Array<string | TelemetryBug>)
    : Array.isArray((payload.summary as ScanSummary | null)?.warnings)
      ? ((payload.summary as ScanSummary).warnings as Array<string | TelemetryBug>)
      : [];

  const summary = (payload.summary as ScanSummary | null) || null;
  // Preserve originally requested targetUrl / isPreviewUrl from scan creation if worker omitted it
  if (summary && existing?.summary?.targetUrl && !summary.targetUrl) {
    summary.targetUrl = existing.summary.targetUrl;
    if (existing.summary.isPreviewUrl && !summary.isPreviewUrl) {
      summary.isPreviewUrl = true;
    }
  }

  const isPrivateScan = isScanPrivateReport({
    store_id: storeId,
    user_id: existing?.user_id || null,
    is_private: existing?.is_private,
    summary: {
      ...(summary || ({} as ScanSummary)),
      isPrivate: Boolean(existing?.is_private || existing?.summary?.isPrivate || summary?.isPrivate),
    },
  });
  if (summary && isPrivateScan) {
    summary.isPrivate = true;
  }

  // Persist Proof Card PNG if included inline by the remote runner (routing private scans to private storage)
  let proofPngUrl = payload.proofPngUrl ? String(payload.proofPngUrl) : null;
  if (!proofPngUrl && typeof payload.proofPngBase64 === "string" && payload.proofPngBase64.length > 0) {
    proofPngUrl = await persistProofPngFromBase64(scanId, payload.proofPngBase64, {
      isPrivate: isPrivateScan,
    });
  }

  // Evaluate store-specific expected pixel baseline drift if attached to a monitored store
  const baselineDriftBugs: TelemetryBug[] = [];
  if (storeId && summary) {
    const storeRec = await getMonitoredStoreById(storeId);
    if (
      storeRec &&
      (storeRec.expected_ga4_ids.length > 0 || storeRec.expected_meta_ids.length > 0)
    ) {
      baselineDriftBugs.push(
        ...evaluateBaselineDrift({
          domain,
          productUrl: summary.productUrl || "",
          expectedGa4Ids: storeRec.expected_ga4_ids,
          expectedMetaIds: storeRec.expected_meta_ids,
          observedGa4Ids: summary.ga4Ids || [],
          observedMetaIds: summary.metaIds || [],
        })
      );
    }
  }

  const { criticalBugs, allBugs } = consolidateAndEnrichBugs(
    [...rawBugs, ...baselineDriftBugs],
    rawWarnings
  );

  let evaluatedCoverage: ReturnType<typeof evaluateScanCoverage> | null = null;
  if (summary) {
    evaluatedCoverage = evaluateScanCoverage({
      domain,
      status: "completed",
      summary,
      bugs: allBugs,
      bug_count: criticalBugs.length,
    });
    summary.verdict = evaluatedCoverage.verdict;
  }

  const updateMeta = await updateScanRecord(scanId, {
    status: "completed",
    bugCount: criticalBugs.length,
    summary,
    bugs: allBugs,
    proofPngUrl,
    errorMessage: null,
    storeId,
    domain,
  });

  if (!updateMeta.applied) {
    return NextResponse.json({
      ok: true,
      duplicate: true,
      ignored: true,
      reason: "already_completed",
      status: "completed",
      alertDecision: "none",
      alertSent: false,
    });
  }

  // Smart alert deduplication with two-phase delivery commit:
  // ONLY commit `last_alerted_fingerprint` AFTER provider actually accepts delivery (`mailRes.sent === true`).
  const recipient =
    (updateMeta.alertsEnabled ? updateMeta.alertEmail : null) ||
    (!storeId && typeof payload.alertEmail === "string" ? payload.alertEmail : null);
  const appUrl = (
    process.env.NEXT_PUBLIC_APP_URL || "https://pixelwarden.onrender.com"
  ).replace(/\/+$/, "");
  let alertSent = false;

  if (
    recipient &&
    ((storeId && updateMeta.alertDecision === "send_regression") ||
      (!storeId && criticalBugs.length > 0))
  ) {
    const mailRes = await sendTransactionalEmail({
      to: recipient,
      subject: `[PixelWarden Alert] ${criticalBugs.length} critical tracking issue(s) on ${domain}`,
      text: [
        `PixelWarden detected ${criticalBugs.length} critical tracking regression(s) on ${domain}.`,
        "",
        ...criticalBugs.map(
          (b, i) =>
            `${i + 1}. ${b.code}${b.pixelId ? ` [${b.pixelId}]` : ""} (${b.stage}): ${b.detail}`
        ),
        "",
        `Inspect full report, Proof PNG & 1-click Retest: ${appUrl}/report/${scanId}`,
      ].join("\n"),
    });
    alertSent = mailRes.sent;
    if (mailRes.sent && storeId) {
      await commitStoreAlertDelivery(storeId, {
        fingerprint: updateMeta.pendingFingerprint,
      });
    }
  } else if (recipient && storeId && updateMeta.alertDecision === "send_recovery") {
    const mailRes = await sendTransactionalEmail({
      to: recipient,
      subject: `[PixelWarden Resolved] Tracking restored on ${domain}`,
      text: [
        `Good news — PixelWarden verified that ${domain} passed its full browser funnel sweep (4/4 stages) with 0 critical issues.`,
        "",
        `Shareable verification report: ${appUrl}/report/${scanId}`,
      ].join("\n"),
    });
    alertSent = mailRes.sent;
    if (mailRes.sent) {
      await commitStoreAlertDelivery(storeId, { fingerprint: null });
    }
  }

  return NextResponse.json({
    ok: true,
    criticalCount: criticalBugs.length,
    advisoryCount: allBugs.length - criticalBugs.length,
    verdict: summary?.verdict || null,
    coverage: evaluatedCoverage
      ? {
          verdict: evaluatedCoverage.verdict,
          headline: evaluatedCoverage.headline,
          explanation: evaluatedCoverage.explanation,
          missingSteps: evaluatedCoverage.missingSteps,
          checkoutInitiated: Boolean(evaluatedCoverage.checkoutInitiated),
        }
      : null,
    finalCriticalBugs: criticalBugs.map((b) => ({
      code: b.code,
      stage: b.stage,
      pixelId: b.pixelId || "",
      detail: b.detail,
      url: b.url,
    })),
    proofPngUrl: proofPngUrl ? `/api/proofs/${scanId}` : null,
    completedAt: updateMeta.completedAt,
    alertDecision: updateMeta.alertDecision,
    alertSent,
  });
}
