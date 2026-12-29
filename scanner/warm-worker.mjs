#!/usr/bin/env node
/**
 * PixelWarden Persistent Warm Chromium Worker (Zero Cold-Start, Fresh Context Per Scan)
 * - Keeps ONE warm Chromium process alive and spawns an isolated BrowserContext per audit
 * - Eliminates GitHub Actions queue (~8s) + install (~19.5s) completely (0s startup overhead)
 * - Delivers Phase 1 completed verdict + eventMatrix immediately, then attaches Proof PNG asynchronously
 *
 * Run:
 *   APP_URL=https://pixelwarden.onrender.com WEBHOOK_SECRET=... PORT=8787 node scanner/warm-worker.mjs
 */
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { launchScannerBrowser, renderProofCard, scanDomain } from "./scan.mjs";

const PORT = Number(process.env.PORT || 8787);
const APP_URL = (process.env.APP_URL || "").replace(/\/+$/, "");
const WEBHOOK_SECRET = process.env.WEBHOOK_SECRET || process.env.SCANNER_WEBHOOK_SECRET || "";
const MAX_CONCURRENT = Math.max(1, Math.min(4, Number(process.env.WORKER_CONCURRENCY || 2)));

if (!APP_URL || !WEBHOOK_SECRET) {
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

function sign(raw) {
  return crypto.createHmac("sha256", WEBHOOK_SECRET).update(raw).digest("hex");
}

function verifySignature(raw, sig) {
  const expected = sign(raw);
  const a = Buffer.from(sig || "");
  const b = Buffer.from(expected);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

async function postWebhook(bodyObj) {
  const raw = JSON.stringify(bodyObj);
  const res = await fetch(`${APP_URL}/api/webhooks/scan-result`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-pixelwarden-signature": sign(raw),
    },
    body: raw,
  });
  const text = await res.text().catch(() => "");
  if (!res.ok) return { ok: false, data: null };
  try {
    return { ok: true, data: JSON.parse(text) };
  } catch {
    return { ok: true, data: null };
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

    if (!rec || String(rec.status || "").startsWith("ERROR:")) {
      await postWebhook({
        scanId: job.scanId,
        storeId: job.storeId || null,
        domain: job.domain,
        status: "failed",
        errorMessage: String(rec?.status || "Empty scan output").replace(/^ERROR:\s*/, ""),
      });
      return;
    }

    // Phase 1: Deliver verdict + eventMatrix immediately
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

    // Phase 2: Async Proof Card PNG off the user's critical wait (using server-authoritative baseline bugs + coverage!)
    // Isolate PNG rendering failures from scan completion so an image error never fails an accepted report!
    try {
      const serverAwareRec = Array.isArray(phase1?.data?.finalCriticalBugs)
        ? { ...rec, criticalBugs: phase1.data.finalCriticalBugs }
        : rec;
      await renderProofCard(browser, serverAwareRec, pngOut, phase1?.data?.coverage || null);
      if (fs.existsSync(pngOut)) {
        const buf = fs.readFileSync(pngOut);
        if (buf.length >= 32 && buf.length <= 2_500_000) {
          await postWebhook({
            scanId: job.scanId,
            storeId: job.storeId || null,
            domain: job.domain,
            proofOnly: true,
            proofPngBase64: buf.toString("base64"),
          });
        }
      }
    } catch (pngErr) {
      await postWebhook({
        scanId: job.scanId,
        storeId: job.storeId || null,
        domain: job.domain,
        proofOnly: true,
        proofError: pngErr instanceof Error ? pngErr.message : String(pngErr),
      }).catch(() => {});
    }
  } catch (err) {
    await postWebhook({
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
