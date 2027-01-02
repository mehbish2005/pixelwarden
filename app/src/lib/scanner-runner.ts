import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import {
  consolidateAndEnrichBugs,
  evaluateBaselineDrift,
  evaluateScanCoverage,
} from "./diagnostics";
import {
  commitStoreAlertDelivery,
  getMonitoredStoreById,
  isShopifyPreviewUrl,
  updateScanRecord,
} from "./data";
import { sendTransactionalEmail } from "./mailer";
import type { ScanSummary, TelemetryBug } from "./types";

const SCANNER_SCRIPT = path.resolve(process.cwd(), "../scanner/scan.mjs");
const LOCAL_PROOFS_DIR = path.resolve(process.cwd(), ".data/proofs");
const REPORTS_DIR = path.resolve(process.cwd(), "../reports");

/**
 * Triggers a live browser telemetry scan:
 * - In Production (when GITHUB_ACTIONS_TOKEN & GITHUB_REPO are set): dispatches the
 *   GitHub Actions Chromium runner workflow and STRICTLY verifies GitHub's HTTP response
 *   so failed dispatches immediately transition to "failed" instead of hanging at "running".
 * - Locally: executes PixelWarden Scanner v2.1 (../scanner/scan.mjs) asynchronously,
 *   deduplicates & tiers findings, evaluates honest coverage verdict, and persists Proof PNG.
 */
export async function dispatchLiveScan(params: {
  scanId: string;
  domain: string;
  targetUrl?: string | null;
  storeId?: string | null;
  pinnedProductUrl?: string | null;
  alertEmail?: string | null;
}): Promise<{ mode: "warm-worker" | "github-actions" | "local-chromium" | "unavailable"; error?: string }> {
  // 0. Optional Warm Browser Worker fast-path (0s queue, 0s install, persistent Chromium!)
  const warmWorkerUrl = process.env.SCANNER_WORKER_URL?.trim().replace(/\/+$/, "");
  const webhookSecret = process.env.SCANNER_WEBHOOK_SECRET?.trim();
  if (warmWorkerUrl && webhookSecret) {
    await updateScanRecord(params.scanId, { status: "running", storeId: params.storeId });
    try {
      const payload = JSON.stringify({
        scanId: params.scanId,
        domain: params.domain,
        targetUrl: params.targetUrl || "",
        storeId: params.storeId || "",
        pinnedProductUrl: params.pinnedProductUrl || "",
        alertEmail: params.alertEmail || "",
      });
      const sig = (await import("node:crypto"))
        .createHmac("sha256", webhookSecret)
        .update(payload)
        .digest("hex");
      const wRes = await fetch(`${warmWorkerUrl}/scan`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-pixelwarden-signature": sig,
        },
        body: payload,
      });
      if (wRes.ok) {
        return { mode: "warm-worker" };
      }
    } catch {
      // Gracefully fall back to GitHub Actions if warm worker is unreachable
    }
  }

  const ghToken = process.env.GITHUB_ACTIONS_TOKEN;
  const ghRepo = process.env.GITHUB_REPO;

  if (ghToken && ghRepo) {
    await updateScanRecord(params.scanId, { status: "running", storeId: params.storeId });
    try {
      const hasSensitivePreviewOrPrivate =
        Boolean(params.storeId) ||
        isShopifyPreviewUrl(params.targetUrl) ||
        isShopifyPreviewUrl(params.domain);
      const safeDispatchDomain = isShopifyPreviewUrl(params.domain)
        ? "redacted-preview.shopifypreview.com"
        : params.domain;
      const ghRes = await fetch(
        `https://api.github.com/repos/${ghRepo}/actions/workflows/pixelwarden-scanner.yml/dispatches`,
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${ghToken}`,
            Accept: "application/vnd.github+json",
            "Content-Type": "application/json",
            "X-GitHub-Api-Version": "2022-11-28",
          },
          body: JSON.stringify({
            ref: process.env.GITHUB_ACTIONS_REF || "main",
            inputs: {
              scan_id: params.scanId,
              domain: safeDispatchDomain,
              store_id: params.storeId || "",
              pinned_product_url: hasSensitivePreviewOrPrivate
                ? ""
                : params.pinnedProductUrl || "",
              target_url: hasSensitivePreviewOrPrivate ? "" : params.targetUrl || "",
            },
          }),
        }
      );

      if (!ghRes.ok) {
        const errBody = await ghRes.text().catch(() => "");
        const reason = `Scanner runner dispatch failed (HTTP ${ghRes.status})${
          errBody ? `: ${errBody.slice(0, 140)}` : ""
        }`;
        await updateScanRecord(params.scanId, {
          status: "failed",
          errorMessage: reason,
          storeId: params.storeId,
        });
        return { mode: "unavailable", error: reason };
      }

      return { mode: "github-actions" };
    } catch (err) {
      const reason =
        err instanceof Error
          ? `Could not contact GitHub Actions runner: ${err.message}`
          : "Could not contact remote scanner runner.";
      await updateScanRecord(params.scanId, {
        status: "failed",
        errorMessage: reason,
        storeId: params.storeId,
      });
      return { mode: "unavailable", error: reason };
    }
  }

  if (!fs.existsSync(SCANNER_SCRIPT)) {
    const reason = "Scanner runner is not configured in this environment.";
    await updateScanRecord(params.scanId, {
      status: "failed",
      errorMessage: reason,
      storeId: params.storeId,
    });
    return { mode: "unavailable", error: reason };
  }

  // Run local PixelWarden Scanner v2.1 asynchronously so HTTP response returns immediately
  const tmpDir = path.resolve(process.cwd(), ".data/tmp");
  fs.mkdirSync(tmpDir, { recursive: true });
  fs.mkdirSync(LOCAL_PROOFS_DIR, { recursive: true });

  const csvPath = path.join(tmpDir, `${params.scanId}.csv`);
  const outPrefix = `live_${params.scanId}`;
  const safePinned = String(params.pinnedProductUrl || "").replace(/[\r\n,]+/g, "");
  const safeTarget = String(params.targetUrl || "").replace(/[\r\n,]+/g, "");
  fs.writeFileSync(
    csvPath,
    `domain,notes,product_url,target_url\n${params.domain},live_webapp,${safePinned},${safeTarget}\n`,
    "utf8"
  );

  await updateScanRecord(params.scanId, { status: "running", storeId: params.storeId });

  const child = spawn(
    process.execPath,
    [SCANNER_SCRIPT, csvPath, "--concurrency=1", `--out=${outPrefix}`],
    {
      cwd: path.dirname(SCANNER_SCRIPT),
      stdio: "ignore",
      detached: false,
    }
  );

  // Guard against hung Chromium child processes (120s hard ceiling)
  const killTimer = setTimeout(() => {
    try {
      child.kill("SIGKILL");
    } catch {}
  }, 120_000);

  child.on("error", async (err) => {
    clearTimeout(killTimer);
    await updateScanRecord(params.scanId, {
      status: "failed",
      errorMessage: `Local Chromium scanner failed to start: ${err.message}`,
      storeId: params.storeId,
    });
  });

  child.on("close", async (code) => {
    clearTimeout(killTimer);
    try {
      const jsonOut = path.join(REPORTS_DIR, `${outPrefix}.json`);
      if (code !== 0 || !fs.existsSync(jsonOut)) {
        await updateScanRecord(params.scanId, {
          status: "failed",
          errorMessage:
            "Could not reach storefront or browser scan timed out. Verify the domain is publicly accessible.",
          storeId: params.storeId,
        });
        return;
      }

      const raw = JSON.parse(fs.readFileSync(jsonOut, "utf8"));
      const rec = Array.isArray(raw) ? raw[0] : raw;
      if (!rec) {
        await updateScanRecord(params.scanId, {
          status: "failed",
          errorMessage: "Scanner produced an empty telemetry result.",
          storeId: params.storeId,
        });
        return;
      }

      if (typeof rec.status === "string" && rec.status.startsWith("ERROR:")) {
        await updateScanRecord(params.scanId, {
          status: "failed",
          errorMessage: rec.status.replace(/^ERROR:\s*/, ""),
          storeId: params.storeId,
        });
        return;
      }

      let proofUrl: string | null = null;
      const srcPng =
        rec.proofImage ||
        path.join(REPORTS_DIR, "screenshots", `${params.domain}_proof.png`);
      if (srcPng && fs.existsSync(srcPng)) {
        const destName = `${params.scanId}.png`;
        fs.copyFileSync(srcPng, path.join(LOCAL_PROOFS_DIR, destName));
        proofUrl = `/api/proofs/${params.scanId}`;
      }

      // Evaluate store-specific expected pixel baseline drift if attached to a monitored store
      const baselineDriftBugs: TelemetryBug[] = [];
      if (params.storeId) {
        const storeRec = await getMonitoredStoreById(params.storeId);
        if (
          storeRec &&
          (storeRec.expected_ga4_ids.length > 0 || storeRec.expected_meta_ids.length > 0)
        ) {
          baselineDriftBugs.push(
            ...evaluateBaselineDrift({
              domain: params.domain,
              productUrl: rec.productUrl || "",
              expectedGa4Ids: storeRec.expected_ga4_ids,
              expectedMetaIds: storeRec.expected_meta_ids,
              observedGa4Ids: rec.ga4Ids || [],
              observedMetaIds: rec.metaIds || [],
            })
          );
        }
      }

      const { criticalBugs, allBugs } = consolidateAndEnrichBugs(
        [...((rec.criticalBugs || []) as TelemetryBug[]), ...baselineDriftBugs],
        (rec.warnings || []) as Array<string | TelemetryBug>
      );

      const summary: ScanSummary = {
        targetUrl: rec.targetUrl || params.targetUrl || "",
        isPreviewUrl: Boolean(rec.isPreviewUrl),
        previewCoverageNote: rec.previewCoverageNote || "",
        siteType: rec.siteType || "ecommerce",
        detectedPlatform: rec.detectedPlatform || "",
        botBlocked: Boolean(rec.botBlocked),
        botBlockReason: rec.botBlockReason || "",
        ga4Ids: rec.ga4Ids || [],
        metaIds: rec.metaIds || [],
        tiktokIds: rec.tiktokIds || [],
        googleAdsIds: rec.googleAdsIds || [],
        pinterestIds: rec.pinterestIds || [],
        snapchatIds: rec.snapchatIds || [],
        klaviyoIds: rec.klaviyoIds || [],
        linkedinIds: rec.linkedinIds || [],
        ga4HitCount: rec.ga4HitCount || 0,
        metaHitCount: rec.metaHitCount || 0,
        tiktokHitCount: rec.tiktokHitCount || 0,
        googleAdsHitCount: rec.googleAdsHitCount || 0,
        pinterestHitCount: rec.pinterestHitCount || 0,
        snapchatHitCount: rec.snapchatHitCount || 0,
        klaviyoHitCount: rec.klaviyoHitCount || 0,
        linkedinHitCount: rec.linkedinHitCount || 0,
        failedCollectorHitCount: Number(rec.failedCollectorHitCount || 0),
        observationWindowTruncated: Boolean(rec.observationWindowTruncated),
        propertyConsentStates: rec.propertyConsentStates || [],
        eventMatrix: rec.eventMatrix || [],
        productFound:
          typeof rec.productFound === "boolean"
            ? rec.productFound
            : Boolean(rec.productUrl),
        secondaryPageUrl: rec.secondaryPageUrl || "",
        secondaryPageVerified: Boolean(rec.secondaryPageVerified),
        atcConfirmed: Boolean(rec.atcConfirmed),
        atcMethod: rec.atcMethod || "Not confirmed",
        checkoutAttempted: Boolean(rec.checkoutAttempted),
        checkoutState: rec.checkoutState || (rec.checkoutConfirmed ? "verified" : "not_attempted"),
        checkoutConfirmed: Boolean(rec.checkoutConfirmed),
        checkoutBeaconObserved: Boolean(rec.checkoutBeaconObserved),
        checkoutHttpStatus:
          typeof rec.checkoutHttpStatus === "number" ? rec.checkoutHttpStatus : null,
        checkoutGate: rec.checkoutGate || "",
        checkoutMethod: rec.checkoutMethod || "Not triggered",
        checkoutUrl: rec.checkoutUrl || "",
        timingMs: rec.timingMs || null,
        metaEventIdCount: Number(rec.metaEventIdCount || 0),
        metaConversionEventCount: Number(rec.metaConversionEventCount || 0),
        consentAccepted: rec.consentAccepted || "No blocking CMP banner",
        productUrl: rec.productUrl || "",
        ga4SampleHits: rec.ga4SampleHits || [],
        metaSampleHits: rec.metaSampleHits || [],
        extraSampleHits: rec.extraSampleHits || [],
        warnings: (rec.warnings || []).map((w: string | TelemetryBug) =>
          typeof w === "string" ? w : `${w.code}: ${w.detail}`
        ),
      };

      const coverage = evaluateScanCoverage({
        domain: params.domain,
        status: "completed",
        summary,
        bugs: allBugs,
        bug_count: criticalBugs.length,
      });
      summary.verdict = coverage.verdict;

      const updateMeta = await updateScanRecord(params.scanId, {
        status: "completed",
        bugCount: criticalBugs.length,
        summary,
        bugs: allBugs,
        proofPngUrl: proofUrl,
        storeId: params.storeId,
        domain: params.domain,
      });

      const recipient =
        (updateMeta.alertsEnabled ? updateMeta.alertEmail : null) ||
        (!params.storeId ? params.alertEmail : null);
      const appUrl = process.env.NEXT_PUBLIC_APP_URL || "http://localhost:3000";

      if (
        recipient &&
        ((params.storeId && updateMeta.alertDecision === "send_regression") ||
          (!params.storeId && criticalBugs.length > 0))
      ) {
        const mailRes = await sendTransactionalEmail({
          to: recipient,
          subject: `[PixelWarden Alert] ${criticalBugs.length} critical tracking issue(s) on ${params.domain}`,
          text: [
            `PixelWarden detected ${criticalBugs.length} critical tracking regression(s) on ${params.domain}.`,
            "",
            ...criticalBugs.map(
              (b, i) =>
                `${i + 1}. ${b.code}${b.pixelId ? ` [${b.pixelId}]` : ""} (${b.stage}): ${b.detail}`
            ),
            "",
            `Inspect full telemetry, fix steps & retest button: ${appUrl}/report/${params.scanId}`,
          ].join("\n"),
        });
        // Two-phase commit: suppress future duplicates ONLY if email provider actually accepted delivery
        if (mailRes.sent && params.storeId) {
          await commitStoreAlertDelivery(params.storeId, {
            fingerprint: updateMeta.pendingFingerprint,
          });
        }
      } else if (
        recipient &&
        params.storeId &&
        updateMeta.alertDecision === "send_recovery"
      ) {
        const mailRes = await sendTransactionalEmail({
          to: recipient,
          subject: `[PixelWarden Resolved] Tracking restored on ${params.domain}`,
          text: [
            `Good news — PixelWarden verified that ${params.domain} passed its full browser funnel audit (4/4 stages) with 0 critical issues.`,
            "",
            `Shareable verification report: ${appUrl}/report/${params.scanId}`,
          ].join("\n"),
        });
        if (mailRes.sent) {
          await commitStoreAlertDelivery(params.storeId, { fingerprint: null });
        }
      }

      // Clean up temporary CSV/JSON files
      try {
        fs.unlinkSync(csvPath);
        fs.unlinkSync(jsonOut);
        const csvOut = path.join(REPORTS_DIR, `${outPrefix}.csv`);
        if (fs.existsSync(csvOut)) fs.unlinkSync(csvOut);
      } catch {}
    } catch (err) {
      await updateScanRecord(params.scanId, {
        status: "failed",
        errorMessage: err instanceof Error ? err.message : "Unexpected scanner parse error.",
        storeId: params.storeId,
      });
    }
  });

  return { mode: "local-chromium" };
}
