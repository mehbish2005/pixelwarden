/**
 * One-time / idempotent Supabase Storage migration script:
 * Moves every legacy private monitored or draft-preview scan's Proof PNG from the
 * public `pixelwarden-proofs` bucket into the private `pixelwarden-private-proofs`
 * bucket, updates `scans.proof_png_url` to the opaque `private:` locator, and deletes
 * the public copy.
 *
 * Run:
 *   cd app && npx -y tsx scripts/migrate_private_proofs.ts
 */
import { createClient } from "@supabase/supabase-js";
import {
  isScanPrivateReport,
  migrateLegacyPrivateProofPng,
} from "../src/lib/data";
import type { ScanRecord } from "../src/lib/types";

async function main() {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL?.trim();
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY?.trim();
  if (!url || !key) {
    console.error("NEXT_PUBLIC_SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY are required.");
    process.exit(1);
  }
  const admin = createClient(url, key, { auth: { persistSession: false } });

  const { data: rows, error } = await admin
    .from("scans")
    .select("*")
    .not("proof_png_url", "is", null);
  if (error) {
    throw new Error(`Could not query scans: ${error.message}`);
  }

  let checked = 0;
  let migrated = 0;
  for (const row of rows || []) {
    const scan: ScanRecord = {
      id: String(row.id),
      store_id: row.store_id ? String(row.store_id) : null,
      user_id: row.user_id ? String(row.user_id) : null,
      is_private: Boolean(row.is_private || row.summary_json?.isPrivate),
      domain: String(row.domain),
      status: row.status,
      bug_count: Number(row.bug_count ?? 0),
      summary: row.summary_json || null,
      bugs: row.bugs_json || [],
      proof_png_url: row.proof_png_url ? String(row.proof_png_url) : null,
      error_message: row.error_message || null,
      created_at: String(row.created_at),
      completed_at: row.completed_at ? String(row.completed_at) : null,
    };
    if (!isScanPrivateReport(scan)) continue;
    checked += 1;
    const res = await migrateLegacyPrivateProofPng(scan);
    if (res.migrated) {
      migrated += 1;
      console.log(`✔ Migrated ${scan.id} (${scan.domain}) -> ${res.locator}`);
    }
  }
  console.log(`Done. Checked ${checked} private scan(s); migrated ${migrated} legacy public PNG(s).`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
