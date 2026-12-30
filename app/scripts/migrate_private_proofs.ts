/**
 * Production Privacy Backfill & Legacy Public Proof Cleanup Inventory Script:
 *   1. Paginates across ALL rows in `public.scans` (never capped at Supabase's 1,000-row limit).
 *   2. Backfills `is_private = true` & `summary_json.isPrivate = true` on every monitored
 *      or authenticated draft-preview scan.
 *   3. Migrates legacy private PNGs from `pixelwarden-proofs` into `pixelwarden-private-proofs`,
 *      retries any `pendingPublicProofCleanup` tombstones, AND verifies via HTTP HEAD that the
 *      old public URL returns a DEFINITIVE denial or missing-object status (400/401/403/404/410) —
 *      keeping cleanup UNVERIFIED on 503/5xx/network outages and exiting non-zero!
 *
 * Run:
 *   cd app && npx -y tsx scripts/migrate_private_proofs.ts
 */
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createClient } from "@supabase/supabase-js";
import {
  isScanPrivateReport,
  migrateLegacyPrivateProofPng,
} from "../src/lib/data";
import type { ScanRecord, ScanSummary } from "../src/lib/types";

const DEFINITIVE_INACCESSIBLE_STATUSES = new Set([400, 401, 403, 404, 410]);

/**
 * Verifies that a legacy public storage URL is genuinely inaccessible.
 * ONLY definitive missing-object / access-denied HTTP responses (400, 401, 403, 404, 410)
 * certify cleanup — HTTP 2xx, 3xx, 429, 5xx (e.g. 503 outage), and network errors keep
 * cleanup UNVERIFIED!
 */
export async function verifyPublicUrlInaccessible(
  publicUrl: string,
  fetchImpl: typeof fetch = fetch
): Promise<{ verifiedInaccessible: boolean; status: number | null; reason: string }> {
  try {
    const res = await fetchImpl(publicUrl, { method: "HEAD", cache: "no-store" });
    if (DEFINITIVE_INACCESSIBLE_STATUSES.has(res.status)) {
      return {
        verifiedInaccessible: true,
        status: res.status,
        reason: `HTTP ${res.status}`,
      };
    }
    return {
      verifiedInaccessible: false,
      status: res.status,
      reason: `Non-definitive HTTP ${res.status}`,
    };
  } catch (err) {
    return {
      verifiedInaccessible: false,
      status: null,
      reason: err instanceof Error ? err.message : "Network error",
    };
  }
}

export interface ProofInventoryDeps {
  supabaseUrl: string;
  pageSize?: number;
  fetchPage: (from: number, to: number) => Promise<Array<Record<string, unknown>>>;
  backfillPrivateFlag: (scan: ScanRecord, nextSummary: Partial<ScanSummary>) => Promise<void>;
  migrateScan: (
    scan: ScanRecord
  ) => Promise<{
    migrated: boolean;
    publicDeleted: boolean;
    pendingCleanup: string | null;
    locator: string | null;
  }>;
  markPendingCleanup?: (scanId: string, objectPath: string) => Promise<void>;
  verifyPublicUrl?: (
    publicUrl: string
  ) => Promise<{ verifiedInaccessible: boolean; status: number | null; reason: string }>;
  log?: (msg: string) => void;
  logError?: (msg: string) => void;
}

export interface ProofInventorySummary {
  totalScannedRows: number;
  pagesFetched: number;
  privateScans: number;
  backfilledPrivacy: number;
  migrated: number;
  cleanupRetriesSucceeded: number;
  remainingCleanupFailures: number;
  failedScanIds: string[];
}

/**
 * Full paginated inventory + migration + definitive deletion verification engine.
 */
export async function runLegacyProofInventory(
  deps: ProofInventoryDeps
): Promise<ProofInventorySummary> {
  const pageSize = Math.max(1, Math.min(1000, deps.pageSize ?? 1000));
  const baseUrl = deps.supabaseUrl.trim().replace(/\/+$/, "");
  const verifyUrl = deps.verifyPublicUrl || ((u: string) => verifyPublicUrlInaccessible(u));
  const log = deps.log || console.log;
  const logError = deps.logError || console.error;

  let totalScannedRows = 0;
  let pagesFetched = 0;
  let privateScans = 0;
  let backfilledPrivacy = 0;
  let migrated = 0;
  let cleanupRetriesSucceeded = 0;
  let remainingCleanupFailures = 0;
  const failedScanIds: string[] = [];

  let offset = 0;
  while (true) {
    const rows = await deps.fetchPage(offset, offset + pageSize - 1);
    pagesFetched += 1;
    totalScannedRows += rows.length;

    for (const row of rows) {
      const summary = (row.summary_json as ScanSummary | null) || null;
      const scan: ScanRecord = {
        id: String(row.id),
        store_id: row.store_id ? String(row.store_id) : null,
        user_id: row.user_id ? String(row.user_id) : null,
        is_private: Boolean(row.is_private || summary?.isPrivate),
        domain: String(row.domain),
        status: row.status as ScanRecord["status"],
        bug_count: Number(row.bug_count ?? 0),
        summary,
        bugs: (row.bugs_json as ScanRecord["bugs"]) || [],
        proof_png_url: row.proof_png_url ? String(row.proof_png_url) : null,
        error_message: row.error_message ? String(row.error_message) : null,
        created_at: String(row.created_at),
        completed_at: row.completed_at ? String(row.completed_at) : null,
      };

      if (!isScanPrivateReport(scan)) continue;
      privateScans += 1;

      // 1. Backfill first-class `is_private` column & sticky `summary_json.isPrivate`
      if (!row.is_private || !scan.summary?.isPrivate) {
        const nextSummary: Partial<ScanSummary> = { ...(scan.summary || {}), isPrivate: true };
        await deps.backfillPrivateFlag(scan, nextSummary);
        scan.is_private = true;
        scan.summary = nextSummary as ScanSummary;
        backfilledPrivacy += 1;
      }

      // 2. Migrate legacy public URL OR retry pending public cleanup tombstone
      const pendingObj = scan.summary?.pendingPublicProofCleanup?.trim() || "";
      const publicMatch =
        scan.proof_png_url && !scan.proof_png_url.startsWith("private:")
          ? scan.proof_png_url.match(/\/storage\/v1\/object\/public\/pixelwarden-proofs\/([^?#]+)/i)
          : null;
      const hadPendingCleanup = Boolean(pendingObj);
      const hadPublicUrl = Boolean(publicMatch);
      if (!hadPendingCleanup && !hadPublicUrl) continue;

      const objectPath = publicMatch ? decodeURIComponent(publicMatch[1]) : pendingObj;
      const oldPublicUrl = hadPublicUrl
        ? scan.proof_png_url!
        : `${baseUrl}/storage/v1/object/public/pixelwarden-proofs/${encodeURIComponent(objectPath)}`;

      const res = await deps.migrateScan(scan);
      if (res.migrated && hadPublicUrl) migrated += 1;

      // 3. Require BOTH confirmed deletion AND a definitive denial/missing-object response (400/401/403/404/410)!
      const headCheck = await verifyUrl(oldPublicUrl);
      if (!res.publicDeleted || !headCheck.verifiedInaccessible) {
        remainingCleanupFailures += 1;
        failedScanIds.push(scan.id);
        // Preserve tombstone so the next authorized read or sweep retries verification & cleanup!
        if (deps.markPendingCleanup && objectPath) {
          await deps.markPendingCleanup(scan.id, objectPath).catch(() => {});
        }
        logError(
          `✖ Public copy NOT certified inaccessible for ${scan.id}: publicDeleted=${res.publicDeleted}, verify=${headCheck.reason} (${oldPublicUrl})`
        );
      } else {
        if (hadPendingCleanup) cleanupRetriesSucceeded += 1;
        log(
          `✔ Verified private & public copy inaccessible (${headCheck.reason}): ${scan.id} (${scan.domain})`
        );
      }
    }

    if (rows.length < pageSize) break;
    offset += pageSize;
  }

  return {
    totalScannedRows,
    pagesFetched,
    privateScans,
    backfilledPrivacy,
    migrated,
    cleanupRetriesSucceeded,
    remainingCleanupFailures,
    failedScanIds,
  };
}

async function main() {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL?.trim().replace(/\/+$/, "");
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY?.trim();
  if (!url || !key) {
    console.error("NEXT_PUBLIC_SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY are required.");
    process.exit(1);
  }
  const admin = createClient(url, key, { auth: { persistSession: false } });

  const summary = await runLegacyProofInventory({
    supabaseUrl: url,
    pageSize: 1000,
    fetchPage: async (from, to) => {
      const { data, error } = await admin
        .from("scans")
        .select("*")
        .order("id", { ascending: true })
        .range(from, to);
      if (error) {
        throw new Error(`Could not query scans [${from}..${to}]: ${error.message}`);
      }
      return (data || []) as Array<Record<string, unknown>>;
    },
    backfillPrivateFlag: async (scan, nextSummary) => {
      const { error: bfErr } = await admin
        .from("scans")
        .update({ is_private: true, summary_json: nextSummary })
        .eq("id", scan.id);
      if (bfErr && /is_private/i.test(bfErr.message)) {
        await admin.from("scans").update({ summary_json: nextSummary }).eq("id", scan.id);
      }
    },
    migrateScan: (scan) => migrateLegacyPrivateProofPng(scan),
    markPendingCleanup: async (scanId, objectPath) => {
      const { data } = await admin
        .from("scans")
        .select("summary_json")
        .eq("id", scanId)
        .single();
      const nextSummary = {
        ...((data?.summary_json as Record<string, unknown>) || {}),
        isPrivate: true,
        pendingPublicProofCleanup: objectPath,
      };
      await admin.from("scans").update({ summary_json: nextSummary }).eq("id", scanId);
    },
  });

  console.log(
    `Summary: totalRows=${summary.totalScannedRows}, pages=${summary.pagesFetched}, privateScans=${summary.privateScans}, backfilledPrivacy=${summary.backfilledPrivacy}, migrated=${summary.migrated}, cleanupRetriesSucceeded=${summary.cleanupRetriesSucceeded}, remainingCleanupFailures=${summary.remainingCleanupFailures}`
  );
  if (summary.remainingCleanupFailures > 0) {
    process.exit(1);
  }
}

const __filename = fileURLToPath(import.meta.url);
const isMainModule =
  Boolean(process.argv[1]) && path.resolve(process.argv[1]) === path.resolve(__filename);

if (isMainModule) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
