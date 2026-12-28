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
    } catch (err) {
      lastErr = err;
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

    // Phase 2: Render & upload Proof Card PNG AFTER user already sees the live report (off the critical path!)
    // Pass the web app's exact evaluated coverage so the PNG verdict & reasons ALWAYS match the web report!
    if (outcome.ok && rec && rec.status === "OK") {
      try {
        const tPng0 = Date.now();
        await renderProofCard(browser, rec, pngOut, outcome.res?.coverage || null);
        if (fs.existsSync(pngOut)) {
          const buf = fs.readFileSync(pngOut);
          if (buf.length >= 32 && buf.length <= 2_500_000) {
            await signedPostJson("/api/webhooks/scan-result", {
              scanId: job.scanId,
              storeId: job.storeId || null,
              domain: job.domain,
              proofOnly: true,
              proofPngBase64: buf.toString("base64"),
            });
            console.log(`[ci-runner] Attached async Proof PNG in ${Date.now() - tPng0}ms`);
          }
        }
      } catch (pngErr) {
        console.warn("[ci-runner] Non-fatal async Proof PNG error:", pngErr?.message || pngErr);
      }
    }
    return outcome;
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
 * Chunked Concurrent Scheduled Sweep:
 * Runs due stores in mini-batches of 3 (`--concurrency=3`) inside a shared Chromium
 * instance and flushes each mini-batch's signed results + Proof PNGs immediately
 * (~30–45s per chunk) so dashboards update continuously and leases never drift.
 */
async function executeBatchedSchedule(jobs) {
  const CHUNK_SIZE = 3;
  let totalOk = 0;

  for (let offset = 0; offset < jobs.length; offset += CHUNK_SIZE) {
    const chunk = jobs.slice(offset, offset + CHUNK_SIZE);
    const batchId = `batch_${Date.now()}_${offset}`;
    const csvPath = path.join(__dirname, `ci_${batchId}.csv`);
    const outPrefix = `gh_${batchId}`;
    const jsonOut = path.join(REPORTS_DIR, `${outPrefix}.json`);
    const csvOut = path.join(REPORTS_DIR, `${outPrefix}.csv`);

    const lines = ["domain,notes,product_url,target_url"];
    for (const job of chunk) {
      lines.push(
        `${csvSafeCell(job.domain)},${csvSafeCell(job.scanId)},${csvSafeCell(job.pinnedProductUrl || "")},${csvSafeCell(job.targetUrl || "")}`
      );
    }
    fs.writeFileSync(csvPath, lines.join("\n") + "\n", "utf8");

    const concurrency = Math.min(3, Math.max(1, chunk.length));
    const timeoutMs = 180_000;

    try {
      console.log(
        `[ci-runner] Launching chunk ${Math.floor(offset / CHUNK_SIZE) + 1}/${Math.ceil(jobs.length / CHUNK_SIZE)} (${chunk.length} store(s), concurrency=${concurrency})`
      );
      const run = await runScanSubprocess(csvPath, outPrefix, concurrency, timeoutMs);

      if (run.code !== 0 || !fs.existsSync(jsonOut)) {
        const msg =
          run.error ||
          `Batched Chromium chunk exited with code ${run.code} without JSON output.`;
        for (const job of chunk) {
          try {
            await signedPostJson("/api/webhooks/scan-result", {
              scanId: job.scanId,
              storeId: job.storeId,
              domain: job.domain,
              status: "failed",
              errorMessage: msg,
            });
          } catch {}
        }
        continue;
      }

      const rawList = JSON.parse(fs.readFileSync(jsonOut, "utf8"));
      const records = Array.isArray(rawList) ? rawList : [rawList];
      const byScanId = new Map();
      const byDomain = new Map();
      for (const r of records) {
        if (r?.notes) byScanId.set(String(r.notes), r);
        if (r?.domain) byDomain.set(String(r.domain).toLowerCase(), r);
      }

      for (const job of chunk) {
        const rec =
          byScanId.get(String(job.scanId)) ||
          byDomain.get(String(job.domain).toLowerCase()) ||
          null;
        try {
          const outcome = await deliverRecordForJob(job, rec);
          if (outcome.ok) totalOk += 1;
        } catch (err) {
          console.error(`[ci-runner] Failed delivering ${job.domain}:`, err);
        }
      }
    } finally {
      for (const f of [csvPath, jsonOut, csvOut]) {
        try {
          if (fs.existsSync(f)) fs.unlinkSync(f);
        } catch {}
      }
    }
  }

  return { okCount: totalOk, total: jobs.length };
}

async function main() {
  const modeArg = process.argv.find((a) => a.startsWith("--mode="));
  const mode = modeArg ? modeArg.split("=")[1] : "single";

  if (mode === "single") {
    const scanId = process.env.SCAN_ID || "";
    const domain = process.env.DOMAIN || "";
    const storeId = process.env.STORE_ID || null;
    const pinnedProductUrl = process.env.PINNED_PRODUCT_URL || "";
    const targetUrl = process.env.TARGET_URL || "";
    if (!scanId || !domain) {
      console.error("[ci-runner] --mode=single requires SCAN_ID and DOMAIN.");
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
