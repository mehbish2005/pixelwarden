/**
 * Production Privacy Backfill & Legacy Public Proof Cleanup Inventory Script:
 *   1. Backfills `is_private = true` & `summary_json.isPrivate = true` on every monitored
 *      or authenticated draft-preview scan in Supabase Postgres.
 *   2. Migrates every legacy private scan's Proof PNG from the public `pixelwarden-proofs`
 *      bucket into the private `pixelwarden-private-proofs` bucket, tracks deletion via
 *      `summary_json.pendingPublicProofCleanup`, and retries any previously failed deletions.
 *   3. Verifies via HTTP HEAD against the old public Supabase Storage URL that the public
 *      object is genuinely inaccessible (non-200) before reporting clean.
 *
 * Run:
 *   cd app && npx -y tsx scripts/migrate_private_proofs.ts
 */
import { createClient } from "@supabase/supabase-js";
import {
  isScanPrivateReport,
  migrateLegacyPrivateProofPng,
} from "../src/lib/data";
import type { ScanRecord, ScanSummary } from "../src/lib/types";

async function main() {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL?.trim().replace(/\/+$/, "");
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY?.trim();
  if (!url || !key) {
    console.error("NEXT_PUBLIC_SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY are required.");
    process.exit(1);
  }
  const admin = createClient(url, key, { auth: { persistSession: false } });

  const { data: rows, error } = await admin.from("scans").select("*");
  if (error) {
    throw new Error(`Could not query scans: ${error.message}`);
  }

  let privateCount = 0;
  let backfilledPrivacy = 0;
  let migrated = 0;
  let cleanupRetriesSucceeded = 0;
  let remainingCleanupFailures = 0;

  for (const row of rows || []) {
    const scan: ScanRecord = {
      id: String(row.id),
      store_id: row.store_id ? String(row.store_id) : null,
      user_id: row.user_id ? String(row.user_id) : null,
      is_private: Boolean(row.is_private || row.summary_json?.isPrivate),
      domain: String(row.domain),
      status: row.status,
      bug_count: Number(row.bug_count ?? 0),
      summary: (row.summary_json as ScanSummary | null) || null,
      bugs: row.bugs_json || [],
      proof_png_url: row.proof_png_url ? String(row.proof_png_url) : null,
      error_message: row.error_message || null,
      created_at: String(row.created_at),
      completed_at: row.completed_at ? String(row.completed_at) : null,
    };

    if (!isScanPrivateReport(scan)) continue;
    privateCount += 1;

    // 1. Backfill first-class `is_private` column & sticky `summary_json.isPrivate`
    if (!row.is_private || !scan.summary?.isPrivate) {
      const nextSummary = { ...(scan.summary || {}), isPrivate: true };
      const { error: bfErr } = await admin
        .from("scans")
        .update({ is_private: true, summary_json: nextSummary })
        .eq("id", scan.id);
      if (bfErr && /is_private/i.test(bfErr.message)) {
        await admin
          .from("scans")
          .update({ summary_json: nextSummary })
          .eq("id", scan.id);
      }
      scan.is_private = true;
      scan.summary = nextSummary as ScanSummary;
      backfilledPrivacy += 1;
    }

    // 2. Migrate legacy public URL OR retry pending public cleanup tombstone
    const hadPendingCleanup = Boolean(scan.summary?.pendingPublicProofCleanup);
    const hadPublicUrl = Boolean(
      scan.proof_png_url &&
        !scan.proof_png_url.startsWith("private:") &&
        /\/storage\/v1\/object\/public\/pixelwarden-proofs\//i.test(scan.proof_png_url)
    );
    if (!hadPendingCleanup && !hadPublicUrl) continue;

    const oldPublicUrl = hadPublicUrl
      ? scan.proof_png_url!
      : `${url}/storage/v1/object/public/pixelwarden-proofs/${encodeURIComponent(
          String(scan.summary?.pendingPublicProofCleanup)
        )}`;

    const res = await migrateLegacyPrivateProofPng(scan);
    if (res.migrated && hadPublicUrl) migrated += 1;
    if (hadPendingCleanup && res.publicDeleted) cleanupRetriesSucceeded += 1;

    // 3. Verify the old public URL is genuinely inaccessible now!
    let publicStillAccessible = false;
    try {
      const headRes = await fetch(oldPublicUrl, { method: "HEAD", cache: "no-store" });
      publicStillAccessible = headRes.ok;
    } catch {
      publicStillAccessible = false;
    }

    if (!res.publicDeleted || publicStillAccessible) {
      remainingCleanupFailures += 1;
      console.error(
        `✖ Public copy STILL accessible or cleanup unconfirmed for ${scan.id}: ${oldPublicUrl}`
      );
    } else {
      console.log(`✔ Verified private & public copy deleted: ${scan.id} (${scan.domain})`);
    }
  }

  console.log(
    `Summary: privateScans=${privateCount}, backfilledPrivacy=${backfilledPrivacy}, migrated=${migrated}, cleanupRetriesSucceeded=${cleanupRetriesSucceeded}, remainingCleanupFailures=${remainingCleanupFailures}`
  );
  if (remainingCleanupFailures > 0) {
    process.exit(1);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
