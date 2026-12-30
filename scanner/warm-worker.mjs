#!/usr/bin/env node
/**
 * PixelWarden Persistent Warm Chromium Worker (Zero Cold-Start, Fresh Context Per Scan)
 * - Keeps ONE warm Chromium process alive and spawns an isolated BrowserContext per audit
 * - Eliminates GitHub Actions queue (~8s) + install (~19.5s) completely (0s startup overhead)
 * - Retries Phase-1 report webhook delivery before EVER rendering or uploading a Proof PNG,
 *   and binds Phase-2 Proof PNG uploads to the accepted report revision (`completedAt`)
 *
 * Run:
 *   APP_URL=https://pixelwarden.onrender.com WEBHOOK_SECRET=... PORT=8787 node scanner/warm-worker.mjs
 */
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { launchScannerBrowser, renderProofCard, scanDomain } from "./scan.mjs";

const __filename = fileURLToPath(import.meta.url);
const isMainModule =
  Boolean(process.argv[1]) && path.resolve(process.argv[1]) === path.resolve(__filename);

const PORT = Number(process.env.PORT || 8787);
const APP_URL = (process.env.APP_URL || "").replace(/\/+$/, "");
const WEBHOOK_SECRET = process.env.WEBHOOK_SECRET || process.env.SCANNER_WEBHOOK_SECRET || "";
const MAX_CONCURRENT = Math.max(1, Math.min(4, Number(process.env.WORKER_CONCURRENCY || 2)));

if (isMainModule && (!APP_URL || !WEBHOOK_SECRET)) {
  console.error("[warm-worker] APP_URL and WEBHOOK_SECRET are required.");
  process.exit(1);
}

let sharedBrowser = null;
let activeJobs = 0;
const queue = [];

async function getWarmBrowser() {
  if (sharedBrowser && sharedBrowser.isConnected()) return sharedBrowser;
  sharedBrowser = await launchScannerBrowser();
  sharedBrowser.on("disconnected", () => {
    sharedBrowser = null;
  });
  return sharedBrowser;
}

export function signWebhookBody(raw, secret = WEBHOOK_SECRET) {
  return crypto.createHmac("sha256", secret).update(raw).digest("hex");
}

function verifySignature(raw, sig) {
  const expected = signWebhookBody(raw);
  const a = Buffer.from(sig || "");
  const b = Buffer.from(expected);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

/**
 * Signed webhook POST with bounded exponential backoff retries on network failures,
 * HTTP 429, and HTTP 5xx (e.g. Render cold start or transient 503).
 */
export async function postWebhookWithRetry(
  bodyObj,
  {
    appUrl = APP_URL,
    secret = WEBHOOK_SECRET,
    maxAttempts = 3,
    baseDelayMs = 1200,
    fetchImpl = fetch,
  } = {}
) {
  const raw = JSON.stringify(bodyObj);
  const sig = signWebhookBody(raw, secret);
  let lastStatus = 0;
  let lastError = "";

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      const res = await fetchImpl(`${appUrl.replace(/\/+$/, "")}/api/webhooks/scan-result`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-pixelwarden-signature": sig,
        },
        body: raw,
      });
      lastStatus = res.status;
      const text = await res.text().catch(() => "");
      if (res.ok) {
        try {
          return { ok: true, status: res.status, attempts: attempt, data: JSON.parse(text) };
        } catch {
          return { ok: true, status: res.status, attempts: attempt, data: null };
        }
      }
      lastError = `HTTP ${res.status}: ${text.slice(0, 200)}`;
      // Never retry non-transient 4xx errors (except 429 Too Many Requests)
      const retryable = res.status === 429 || res.status >= 500;
      if (!retryable) {
        return { ok: false, status: res.status, attempts: attempt, data: null, error: lastError };
      }
    } catch (err) {
      lastStatus = 0;
      lastError = err instanceof Error ? err.message : String(err);
    }

    if (attempt < maxAttempts) {
      const delay = baseDelayMs * attempt;
      if (delay > 0) {
        await new Promise((r) => setTimeout(r, delay));
      }
    }
  }

  return { ok: false, status: lastStatus, attempts: maxAttempts, data: null, error: lastError };
}

/**
 * Strict two-phase result delivery:
 *   1. Deliver Phase-1 completed report WITH retries first.
 *   2. ONLY if Phase-1 is accepted (`phase1.ok === true`), render & deliver Phase-2 Proof PNG
 *      bound to the accepted report revision (`completedAt`).
 *   3. If Phase-1 fails after all retries (e.g. persistent HTTP 503), abort cleanly and NEVER
 *      upload an orphan Proof PNG against an unaccepted report!
 */
export async function deliverWarmJobResult({
  job,
  rec,
  browser,
  pngOut,
  postWebhook = postWebhookWithRetry,
  renderProof = renderProofCard,
}) {
  if (!rec || String(rec.status || "").startsWith("ERROR:")) {
    await postWebhook({
      scanId: job.scanId,
      storeId: job.storeId || null,
      domain: job.domain,
      status: "failed",
      errorMessage: String(rec?.status || "Empty scan output").replace(/^ERROR:\s*/, ""),
    });
    return { ok: false, phase1Ok: false, proofSent: false };
  }

  // Phase 1: Deliver verdict + eventMatrix with retries FIRST
  const phase1 = await postWebhook({
    scanId: job.scanId,
    storeId: job.storeId || null,
    domain: job.domain,
    alertEmail: job.alertEmail || null,
    status: "completed",
    bugs: rec.criticalBugs || [],
    warnings: rec.warnings || [],
    summary: {
      ...rec,
      warnings: (rec.warnings || []).map((w) =>
        typeof w === "string" ? w : `${w.code}: ${w.detail}`
      ),
    },
  });

  if (!phase1?.ok) {
    console.error(
      `[warm-worker] Phase-1 report delivery failed for ${job.scanId} (${phase1?.error || `status=${phase1?.status}`}); skipping Proof PNG upload.`
    );
    return {
      ok: false,
      phase1Ok: false,
      proofSent: false,
      phase1Status: phase1?.status || 0,
      phase1Attempts: phase1?.attempts || 0,
    };
  }

  const acceptedRevision = phase1?.data?.completedAt
    ? (() => {
        const ms = Date.parse(String(phase1.data.completedAt));
        return Number.isFinite(ms) ? new Date(ms).toISOString() : String(phase1.data.completedAt);
      })()
    : null;

  // Phase 2: Async Proof Card PNG off the user's critical wait (bound to accepted report revision!)
  // Isolate PNG rendering failures from scan completion so an image error never fails an accepted report!
  try {
    const serverAwareRec = Array.isArray(phase1?.data?.finalCriticalBugs)
      ? { ...rec, criticalBugs: phase1.data.finalCriticalBugs }
      : rec;
    await renderProof(browser, serverAwareRec, pngOut, phase1?.data?.coverage || null);
    if (fs.existsSync(pngOut)) {
      const buf = fs.readFileSync(pngOut);
      if (buf.length >= 32 && buf.length <= 2_500_000) {
        const phase2 = await postWebhook({
          scanId: job.scanId,
          storeId: job.storeId || null,
          domain: job.domain,
          proofOnly: true,
          completedAt: acceptedRevision,
          proofPngBase64: buf.toString("base64"),
        });
        return {
          ok: true,
          phase1Ok: true,
          proofSent: true,
          proofAccepted: Boolean(phase2?.ok),
          completedAt: acceptedRevision,
        };
      }
    }
    return { ok: true, phase1Ok: true, proofSent: false, completedAt: acceptedRevision };
  } catch (pngErr) {
    await postWebhook({
      scanId: job.scanId,
      storeId: job.storeId || null,
      domain: job.domain,
      proofOnly: true,
      completedAt: acceptedRevision,
      proofError: pngErr instanceof Error ? pngErr.message : String(pngErr),
    }).catch(() => {});
    return { ok: true, phase1Ok: true, proofSent: false, proofError: true, completedAt: acceptedRevision };
  }
}

async function runJob(job) {
  const pngOut = path.join(os.tmpdir(), `pw_proof_${job.scanId}.png`);
  try {
    const browser = await getWarmBrowser();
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
    await deliverWarmJobResult({ job, rec, browser, pngOut });
  } catch (err) {
    await postWebhookWithRetry({
      scanId: job.scanId,
      storeId: job.storeId || null,
      domain: job.domain,
      status: "failed",
      errorMessage: err instanceof Error ? err.message : String(err),
    }).catch(() => {});
  } finally {
    try {
      if (fs.existsSync(pngOut)) fs.unlinkSync(pngOut);
    } catch {}
  }
}

function drainQueue() {
  while (activeJobs < MAX_CONCURRENT && queue.length > 0) {
    const next = queue.shift();
    activeJobs += 1;
    runJob(next)
      .catch(() => {})
      .finally(() => {
        activeJobs -= 1;
        drainQueue();
      });
  }
}

if (isMainModule) {
  const server = http.createServer((req, res) => {
    if (req.method === "GET" && req.url === "/health") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          ok: true,
          warm: Boolean(sharedBrowser && sharedBrowser.isConnected()),
          activeJobs,
          queued: queue.length,
        })
      );
      return;
    }

    if (req.method === "POST" && req.url === "/scan") {
      let raw = "";
      req.on("data", (chunk) => {
        raw += chunk;
        if (raw.length > 65_536) req.destroy();
      });
      req.on("end", () => {
        const sig = String(req.headers["x-pixelwarden-signature"] || "");
        if (!verifySignature(raw, sig)) {
          res.writeHead(401, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "Invalid signature" }));
          return;
        }
        try {
          const job = JSON.parse(raw);
          if (!job?.scanId || !job?.domain) {
            res.writeHead(400, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ error: "Missing scanId or domain" }));
            return;
          }
          queue.push(job);
          drainQueue();
          res.writeHead(202, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ accepted: true, queued: queue.length, activeJobs }));
        } catch {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "Invalid JSON" }));
        }
      });
      return;
    }

    res.writeHead(404);
    res.end();
  });

  getWarmBrowser()
    .then(() => console.log("[warm-worker] Chromium pre-warmed and ready."))
    .catch((err) => console.warn("[warm-worker] Lazy Chromium warmup:", err?.message));

  server.listen(PORT, "0.0.0.0", () => {
    console.log(`[warm-worker] Listening on :${PORT} (concurrency=${MAX_CONCURRENT})`);
  });
}
