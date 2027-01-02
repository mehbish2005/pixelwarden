#!/usr/bin/env node
/**
 * PixelWarden Production CI & Recurring Monitoring Runner (Node 22)
 *
 * Supports two modes invoked by `.github/workflows/pixelwarden-scanner.yml`:
 *   1. `--mode=single`   -> Executes a single `workflow_dispatch` live scan (SCAN_ID, DOMAIN, STORE_ID, PINNED_PRODUCT_URL)
 *   2. `--mode=schedule` -> Hourly cron (`0 * * * *`): fetches all due paid stores
 *                           (Scale 6h, Agency 12h, Starter 24h) via signed `POST /api/cron/due-stores`,
 *                           runs ONE batched concurrent Chromium sweep (`--concurrency=3`) to minimize
 *                           runner minutes (~5x faster than per-store cold browser launches), encodes
 *                           each store's Proof Card PNG, and delivers signed results with retries.
 */

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { launchScannerBrowser, renderProofCard, scanDomain } from "./scan.mjs";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const SCANNER_SCRIPT = path.join(__dirname, "scan.mjs");
const REPORTS_DIR = path.resolve(__dirname, "../reports");

const APP_URL = (process.env.APP_URL || "").replace(/\/+$/, "");
const WEBHOOK_SECRET = process.env.WEBHOOK_SECRET || "";

if (!APP_URL || !WEBHOOK_SECRET) {
  console.error("[ci-runner] Missing APP_URL or WEBHOOK_SECRET environment variables.");
  process.exit(1);
}

function signBody(rawBody) {
  return crypto.createHmac("sha256", WEBHOOK_SECRET).update(rawBody).digest("hex");
}

async function signedPostJson(endpointPath, bodyObj, maxAttempts = 3) {
  const url = `${APP_URL}${endpointPath}`;
  const rawBody = JSON.stringify(bodyObj);
  const sig = signBody(rawBody);

  let lastErr = null;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      const res = await fetch(url, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-pixelwarden-signature": sig,
        },
        body: rawBody,
      });
      const text = await res.text();
      if (res.ok) {
        try {
          return JSON.parse(text);
        } catch {
          return { ok: true, raw: text };
        }
      }
      lastErr = new Error(`HTTP ${res.status} from ${endpointPath}: ${text.slice(0, 200)}`);
      // Retry only transient 429 / 5xx server failures; fail fast on 4xx client errors
      const retryable = res.status === 429 || res.status >= 500;
      if (!retryable) {
        throw lastErr;
      }
    } catch (err) {
      lastErr = err;
      if (err instanceof Error && /^HTTP 4(?!29)\d\d /.test(err.message)) {
        throw err;
      }
    }

    if (attempt < maxAttempts) {
      const backoffMs = attempt * 1500;
      console.warn(
        `[ci-runner] Attempt ${attempt}/${maxAttempts} failed for ${endpointPath}; retrying in ${backoffMs}ms...`
      );
      await new Promise((r) => setTimeout(r, backoffMs));
    }
  }
  throw lastErr || new Error(`Signed POST failed for ${endpointPath}`);
}

function runScanSubprocess(csvPath, outPrefix, concurrency = 1, timeoutMs = 150_000) {
  return new Promise((resolve) => {
    const child = spawn(
      process.execPath,
      [SCANNER_SCRIPT, csvPath, `--concurrency=${concurrency}`, `--out=${outPrefix}`],
      {
        cwd: __dirname,
        stdio: "inherit",
      }
    );

    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      try {
        child.kill("SIGKILL");
      } catch {}
    }, timeoutMs);

    child.on("error", (err) => {
      clearTimeout(timer);
      resolve({ code: 1, error: err.message });
    });

    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({
        code: timedOut ? 124 : code ?? 1,
        error: timedOut ? `Headless Chromium scan exceeded ${Math.round(timeoutMs / 1000)}s timeout.` : null,
      });
    });
  });
}

function csvSafeCell(val) {
  const s = String(val || "").replace(/[\r\n,]+/g, " ").trim();
  return s;
}

async function deliverRecordForJob(job, rec) {
  const { scanId, domain, storeId = null, alertEmail = null } = job;

  if (!rec || (typeof rec.status === "string" && rec.status.startsWith("ERROR:"))) {
    const errMsg =
      typeof rec?.status === "string"
        ? rec.status.replace(/^ERROR:\s*/, "")
        : "Scanner returned an empty record.";
    await signedPostJson("/api/webhooks/scan-result", {
      scanId,
      storeId,
      domain,
      status: "failed",
      errorMessage: errMsg,
    });
    return { ok: false, domain, error: errMsg };
  }

  let proofPngBase64 = null;
  const pngPath =
    rec.proofImage || path.join(REPORTS_DIR, "screenshots", `${domain}_proof.png`);
  if (pngPath && fs.existsSync(pngPath)) {
    const buf = fs.readFileSync(pngPath);
    if (buf.length >= 32 && buf.length <= 2_500_000) {
      proofPngBase64 = buf.toString("base64");
    }
  }

  const res = await signedPostJson("/api/webhooks/scan-result", {
    scanId,
    storeId,
    domain,
    alertEmail,
    status: "completed",
    bugs: rec.criticalBugs || [],
    warnings: rec.warnings || [],
    proofPngBase64,
    summary: {
      targetUrl: rec.targetUrl || "",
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
      warnings: (rec.warnings || []).map((w) =>
        typeof w === "string" ? w : `${w.code}: ${w.detail}`
      ),
    },
  });

  console.log(
    `[ci-runner] Delivered ${domain} -> verdict=${res.verdict || "n/a"}, critical=${res.criticalCount ?? 0}, proof=${res.proofPngUrl ? "uploaded" : "none"}`
  );
  return { ok: true, domain, res };
}

async function executeSingleJob(job) {
  const safeId = String(job.scanId).replace(/[^a-zA-Z0-9_-]/g, "");
  const pngOut = path.join(REPORTS_DIR, "screenshots", `${safeId}_proof.png`);
  fs.mkdirSync(path.dirname(pngOut), { recursive: true });

  let browser = null;
  try {
    console.log(`[ci-runner] Fast single-process scan for ${job.domain} (scanId=${job.scanId})`);
    browser = await launchScannerBrowser();

    // Phase 1: Run browser audit with skipProof=true and deliver completed verdict + eventMatrix IMMEDIATELY
    const rec = await scanDomain(
      browser,
      {
        domain: job.domain,
        notes: job.scanId,
        pinnedProductUrl: job.pinnedProductUrl || "",
        targetUrl: job.targetUrl || "",
      },
      { skipProof: true }
    );
    const outcome = await deliverRecordForJob(job, rec);

    // Phase 2: Render & upload Proof Card PNG AFTER server saves final verdict + baseline findings!
    // Every PNG is keyed strictly by scanId and rendered with server-authoritative `finalCriticalBugs` + `coverage`.
    // Failures persist `proofStatus="failed"` on the report AND exit non-zero in CI so a green workflow NEVER hides missing evidence!
    let proofAttached = true;
    if (outcome.ok && rec && rec.status === "OK") {
      proofAttached = false;
      const acceptedRevision = outcome.res?.completedAt
        ? new Date(outcome.res.completedAt).toISOString()
        : null;
      try {
        const tPng0 = Date.now();
        const serverAwareRec =
          Array.isArray(outcome.res?.finalCriticalBugs)
            ? { ...rec, criticalBugs: outcome.res.finalCriticalBugs }
            : rec;
        await renderProofCard(browser, serverAwareRec, pngOut, outcome.res?.coverage || null);
        if (!fs.existsSync(pngOut)) {
          throw new Error("Proof PNG file was not written by Chromium renderer.");
        }
        const buf = fs.readFileSync(pngOut);
        if (buf.length < 32 || buf.length > 2_500_000) {
          throw new Error(`Proof PNG size out of bounds (${buf.length} bytes).`);
        }
        const proofRes = await signedPostJson("/api/webhooks/scan-result", {
          scanId: job.scanId,
          storeId: job.storeId || null,
          domain: job.domain,
          proofOnly: true,
          completedAt: acceptedRevision,
          proofPngBase64: buf.toString("base64"),
        });
        if (!proofRes?.proofAttached) {
          throw new Error(
            `Proof PNG webhook returned proofAttached=false (${proofRes?.reason || "unknown"})`
          );
        }
        proofAttached = true;
        console.log(`[ci-runner] Attached async Proof PNG (${safeId}) in ${Date.now() - tPng0}ms`);
      } catch (pngErr) {
        const pngMsg = pngErr instanceof Error ? pngErr.message : String(pngErr);
        console.error("[ci-runner] Proof PNG attachment failed:", pngMsg);
        // Persist proof failure independently — NEVER overwrite or fail the completed scan report!
        await signedPostJson("/api/webhooks/scan-result", {
          scanId: job.scanId,
          storeId: job.storeId || null,
          domain: job.domain,
          proofOnly: true,
          completedAt: acceptedRevision,
          proofError: pngMsg,
        }).catch(() => {});
        return { ...outcome, ok: false, proofAttached: false, proofError: pngMsg };
      }
    }
    return { ...outcome, proofAttached };
  } catch (err) {
    const errMsg = err instanceof Error ? err.message : String(err);
    try {
      await signedPostJson("/api/webhooks/scan-result", {
        scanId: job.scanId,
        storeId: job.storeId || null,
        domain: job.domain,
        status: "failed",
        errorMessage: errMsg,
      });
    } catch {}
    return { ok: false, domain: job.domain, error: errMsg };
  } finally {
    if (browser) await browser.close().catch(() => {});
    try {
      if (fs.existsSync(pngOut)) fs.unlinkSync(pngOut);
    } catch {}
  }
}

/**
 * Unified Server-Authoritative Concurrent Scheduled Sweep:
 * Uses the EXACT same 2-phase pipeline as on-demand and warm-worker scans:
 *   1. Runs up to 3 concurrent stores inside ONE shared warm Chromium instance (`skipProof: true`)
 *   2. Posts Phase 1 findings so the server evaluates store-specific expected-pixel baselines & saves final verdict
 *   3. Renders each store's scanId-keyed Proof PNG (`${scanId}_proof.png`) AFTER the server returns
 *      authoritative `finalCriticalBugs` + `coverage`, eliminating both PNG filename collisions
 *      and baseline-verdict mismatches!
 */
async function executeBatchedSchedule(jobs) {
  const CONCURRENCY = Math.min(3, Math.max(1, jobs.length));
  fs.mkdirSync(path.join(REPORTS_DIR, "screenshots"), { recursive: true });
  let totalOk = 0;
  let browser = null;

  try {
    browser = await launchScannerBrowser();
    let cursor = 0;

    async function worker() {
      while (true) {
        const idx = cursor++;
        if (idx >= jobs.length) break;
        const job = jobs[idx];
        const safeId = String(job.scanId).replace(/[^a-zA-Z0-9_-]/g, "");
        const pngOut = path.join(REPORTS_DIR, "screenshots", `${safeId}_proof.png`);
        try {
          console.log(`[ci-runner] Scheduled scan (${idx + 1}/${jobs.length}): ${job.domain} (scanId=${job.scanId})`);
          const rec = await scanDomain(
            browser,
            {
              domain: job.domain,
              notes: job.scanId,
              pinnedProductUrl: job.pinnedProductUrl || "",
              targetUrl: job.targetUrl || "",
            },
            { skipProof: true }
          );
          const outcome = await deliverRecordForJob(job, rec);
          if (outcome.ok) {
            let jobFullyOk = true;
            if (rec && rec.status === "OK") {
              const acceptedRevision = outcome.res?.completedAt
                ? new Date(outcome.res.completedAt).toISOString()
                : null;
              try {
                const serverAwareRec =
                  Array.isArray(outcome.res?.finalCriticalBugs)
                    ? { ...rec, criticalBugs: outcome.res.finalCriticalBugs }
                    : rec;
                await renderProofCard(browser, serverAwareRec, pngOut, outcome.res?.coverage || null);
                if (!fs.existsSync(pngOut)) {
                  throw new Error("Proof PNG file was not written by Chromium renderer.");
                }
                const buf = fs.readFileSync(pngOut);
                if (buf.length < 32 || buf.length > 2_500_000) {
                  throw new Error(`Proof PNG size out of bounds (${buf.length} bytes).`);
                }
                const proofRes = await signedPostJson("/api/webhooks/scan-result", {
                  scanId: job.scanId,
                  storeId: job.storeId || null,
                  domain: job.domain,
                  proofOnly: true,
                  completedAt: acceptedRevision,
                  proofPngBase64: buf.toString("base64"),
                });
                if (!proofRes?.proofAttached) {
                  throw new Error(
                    `Scheduled Proof PNG webhook returned proofAttached=false (${proofRes?.reason || "unknown"})`
                  );
                }
              } catch (pngErr) {
                jobFullyOk = false;
                const pngMsg = pngErr instanceof Error ? pngErr.message : String(pngErr);
                console.error(`[ci-runner] Scheduled Proof PNG attachment failed for ${job.domain}:`, pngMsg);
                await signedPostJson("/api/webhooks/scan-result", {
                  scanId: job.scanId,
                  storeId: job.storeId || null,
                  domain: job.domain,
                  proofOnly: true,
                  completedAt: acceptedRevision,
                  proofError: pngMsg,
                }).catch(() => {});
              }
            }
            if (jobFullyOk) {
              totalOk += 1;
            }
          }
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          console.error(`[ci-runner] Scheduled job failed for ${job.domain}:`, msg);
          await signedPostJson("/api/webhooks/scan-result", {
            scanId: job.scanId,
            storeId: job.storeId || null,
            domain: job.domain,
            status: "failed",
            errorMessage: msg,
          }).catch(() => {});
        } finally {
          try {
            if (fs.existsSync(pngOut)) fs.unlinkSync(pngOut);
          } catch {}
        }
      }
    }

    await Promise.all(Array.from({ length: CONCURRENCY }, () => worker()));
  } finally {
    if (browser) await browser.close().catch(() => {});
  }

  return { okCount: totalOk, total: jobs.length };
}

async function main() {
  const modeArg = process.argv.find((a) => a.startsWith("--mode="));
  const mode = modeArg ? modeArg.split("=")[1] : "single";

  if (mode === "single") {
    const scanId = process.env.SCAN_ID || "";
    let domain = process.env.DOMAIN || "";
    let storeId = process.env.STORE_ID || null;
    let pinnedProductUrl = process.env.PINNED_PRODUCT_URL || "";
    let targetUrl = process.env.TARGET_URL || "";
    if (!scanId) {
      console.error("[ci-runner] --mode=single requires SCAN_ID.");
      process.exit(1);
    }
    // Hydrate private/preview targetUrl & domain securely via signed API when omitted from public workflow inputs
    const needsHydration =
      !domain ||
      domain.startsWith("redacted-") ||
      (!targetUrl && (Boolean(storeId) || !domain.includes("."))) ||
      !targetUrl;
    if (needsHydration && process.env.APP_URL && process.env.SCANNER_WEBHOOK_SECRET) {
      try {
        const job = await signedPostJson("/api/webhooks/scan-job", { scanId });
        if (job?.ok) {
          if (job.domain) domain = job.domain;
          if (job.storeId) storeId = job.storeId;
          if (job.targetUrl) targetUrl = job.targetUrl;
          if (job.pinnedProductUrl) pinnedProductUrl = job.pinnedProductUrl;
        }
      } catch (err) {
        console.warn(`[ci-runner] /api/webhooks/scan-job hydrate fallback: ${err.message}`);
      }
    }
    if (!domain || domain.startsWith("redacted-")) {
      console.error("[ci-runner] Could not resolve real target domain for scanId:", scanId);
      process.exit(1);
    }
    const outcome = await executeSingleJob({ scanId, domain, storeId, pinnedProductUrl, targetUrl });
    if (!outcome.ok) process.exit(1);
    return;
  }

  if (mode === "schedule") {
    console.log("[ci-runner] Querying /api/cron/due-stores for batched recurring sweep...");
    const data = await signedPostJson("/api/cron/due-stores", {
      trigger: "github-actions-hourly-cron",
      timestamp: new Date().toISOString(),
    });
    const due = Array.isArray(data?.due) ? data.due : [];
    console.log(`[ci-runner] ${due.length} monitored store(s) due this hour.`);
    if (due.length === 0) return;

    const { okCount, total } = await executeBatchedSchedule(due);
    console.log(`[ci-runner] Batched scheduled sweep complete: ${okCount}/${total} succeeded.`);
    if (okCount < total) {
      console.error(
        `[ci-runner] ${total - okCount} scheduled store scan(s) failed — exiting nonzero so CI alerts the operator.`
      );
      process.exit(1);
    }
    return;
  }

  console.error(`[ci-runner] Unknown mode: ${mode}`);
  process.exit(1);
}

main().catch((err) => {
  console.error("[ci-runner] Fatal error:", err);
  process.exit(1);
});
