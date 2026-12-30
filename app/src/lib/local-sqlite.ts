import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

/**
 * Local embedded relational SQLite database (Node 22 native `node:sqlite`)
 * used ONLY when NEXT_PUBLIC_SUPABASE_URL is not yet configured during local preview.
 *
 * Mirrors the exact enterprise PostgreSQL schema in `supabase/schema.sql`:
 * - Zero hardcoded user accounts or emails
 * - Dynamic per-user random 16-byte salted scrypt password hashing
 * - Timing-safe hash comparison & cryptographically signed session tokens
 */

const DATA_DIR = path.resolve(process.cwd(), ".data");
const DB_PATH = path.join(DATA_DIR, "pixelwarden-local.sqlite");

const globalForSqlite = globalThis as unknown as {
  __pixelwardenLocalSqlite?: DatabaseSync;
};

export function getLocalSqlite(): DatabaseSync {
  if (globalForSqlite.__pixelwardenLocalSqlite) {
    return globalForSqlite.__pixelwardenLocalSqlite;
  }
  fs.mkdirSync(DATA_DIR, { recursive: true });
  const db = new DatabaseSync(DB_PATH);
  db.exec("PRAGMA busy_timeout = 5000;");
  db.exec("PRAGMA journal_mode = WAL;");
  db.exec("PRAGMA foreign_keys = ON;");

  db.exec(`
    CREATE TABLE IF NOT EXISTS auth_users (
      id TEXT PRIMARY KEY,
      email TEXT NOT NULL UNIQUE,
      password_hash TEXT NOT NULL,
      email_verified INTEGER NOT NULL DEFAULT 1,
      reset_token TEXT,
      reset_token_expires TEXT,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS profiles (
      id TEXT PRIMARY KEY REFERENCES auth_users(id) ON DELETE CASCADE,
      email TEXT NOT NULL UNIQUE,
      full_name TEXT,
      company_name TEXT,
      plan_tier TEXT NOT NULL DEFAULT 'free' CHECK (plan_tier IN ('free','starter','agency','scale','store')),
      plan_status TEXT NOT NULL DEFAULT 'active' CHECK (plan_status IN ('active','past_due','canceled')),
      store_limit INTEGER NOT NULL DEFAULT 0,
      razorpay_customer_id TEXT,
      razorpay_subscription_id TEXT,
      current_period_end TEXT,
      referred_by_code TEXT,
      is_partner INTEGER NOT NULL DEFAULT 0,
      partner_code TEXT UNIQUE,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS stores (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
      domain TEXT NOT NULL,
      label TEXT NOT NULL,
      alert_email TEXT NOT NULL,
      alerts_enabled INTEGER NOT NULL DEFAULT 1,
      expected_ga4_ids TEXT NOT NULL DEFAULT '',
      expected_meta_ids TEXT NOT NULL DEFAULT '',
      pinned_product_url TEXT,
      last_status TEXT NOT NULL DEFAULT 'pending' CHECK (last_status IN ('pass','warn','fail','pending')),
      last_bug_count INTEGER NOT NULL DEFAULT 0,
      last_scan_id TEXT,
      last_scanned_at TEXT,
      last_attempt_at TEXT,
      consecutive_failures INTEGER NOT NULL DEFAULT 0,
      last_alerted_fingerprint TEXT,
      last_alerted_at TEXT,
      created_at TEXT NOT NULL,
      UNIQUE(user_id, domain)
    );

    CREATE TABLE IF NOT EXISTS scans (
      id TEXT PRIMARY KEY,
      store_id TEXT REFERENCES stores(id) ON DELETE SET NULL,
      user_id TEXT REFERENCES profiles(id) ON DELETE SET NULL,
      is_private INTEGER NOT NULL DEFAULT 0,
      requester_ip TEXT,
      retest_of_scan_id TEXT,
      execution_mode TEXT NOT NULL DEFAULT 'ondemand' CHECK (execution_mode IN ('ondemand','scheduled')),
      lease_expires_at TEXT,
      domain TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'queued' CHECK (status IN ('queued','running','completed','failed')),
      bug_count INTEGER NOT NULL DEFAULT 0,
      summary_json TEXT,
      bugs_json TEXT NOT NULL DEFAULT '[]',
      proof_png_url TEXT,
      error_message TEXT,
      created_at TEXT NOT NULL,
      completed_at TEXT
    );

    CREATE TABLE IF NOT EXISTS billing_checkouts (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
      plan_tier TEXT NOT NULL CHECK (plan_tier IN ('starter','agency','scale')),
      expected_currency TEXT NOT NULL DEFAULT 'USD',
      expected_amount_cents INTEGER NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','paid','canceled','expired')),
      provider_payment_id TEXT,
      created_at TEXT NOT NULL,
      completed_at TEXT
    );

    CREATE TABLE IF NOT EXISTS billing_events (
      id TEXT PRIMARY KEY,
      event_type TEXT NOT NULL,
      payment_id TEXT UNIQUE,
      user_id TEXT,
      plan_tier TEXT,
      amount_cents INTEGER,
      currency TEXT,
      processed_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS support_tickets (
      id TEXT PRIMARY KEY,
      ticket_code TEXT NOT NULL UNIQUE,
      user_id TEXT REFERENCES profiles(id) ON DELETE SET NULL,
      email TEXT NOT NULL,
      plan_tier TEXT NOT NULL DEFAULT 'free',
      priority TEXT NOT NULL DEFAULT 'general',
      category TEXT NOT NULL,
      store_domain TEXT,
      subject TEXT NOT NULL,
      message TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','in_progress','resolved')),
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS partner_referrals (
      id TEXT PRIMARY KEY,
      partner_code TEXT NOT NULL,
      referred_user_email TEXT NOT NULL,
      plan_tier TEXT NOT NULL,
      amount_usd REAL NOT NULL,
      commission_usd REAL NOT NULL,
      payment_id TEXT UNIQUE,
      status TEXT NOT NULL DEFAULT 'pending',
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS partner_clicks (
      id TEXT PRIMARY KEY,
      partner_code TEXT NOT NULL,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS telemetry_events (
      id TEXT PRIMARY KEY,
      store_id TEXT NOT NULL REFERENCES stores(id) ON DELETE CASCADE,
      user_id TEXT NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
      event_kind TEXT NOT NULL CHECK (event_kind IN ('shopify_order','checkout_pixel')),
      order_ref TEXT NOT NULL,
      value_amount REAL NOT NULL DEFAULT 0,
      currency TEXT NOT NULL DEFAULT 'USD',
      has_ga4_purchase INTEGER NOT NULL DEFAULT 0,
      has_meta_purchase INTEGER NOT NULL DEFAULT 0,
      has_meta_event_id INTEGER NOT NULL DEFAULT 0,
      meta_browser_event_id TEXT,
      meta_server_event_id TEXT,
      recorded_at TEXT NOT NULL,
      UNIQUE(store_id, event_kind, order_ref)
    );
  `);

  // Non-destructive column migrations for pre-existing local SQLite files
  const migrations = [
    "ALTER TABLE scans ADD COLUMN is_private INTEGER NOT NULL DEFAULT 0",
    "ALTER TABLE scans ADD COLUMN requester_ip TEXT",
    "ALTER TABLE scans ADD COLUMN retest_of_scan_id TEXT",
    "ALTER TABLE scans ADD COLUMN execution_mode TEXT NOT NULL DEFAULT 'ondemand'",
    "ALTER TABLE scans ADD COLUMN lease_expires_at TEXT",
    "ALTER TABLE stores ADD COLUMN expected_ga4_ids TEXT NOT NULL DEFAULT ''",
    "ALTER TABLE stores ADD COLUMN expected_meta_ids TEXT NOT NULL DEFAULT ''",
    "ALTER TABLE stores ADD COLUMN pinned_product_url TEXT",
    "ALTER TABLE stores ADD COLUMN last_attempt_at TEXT",
    "ALTER TABLE stores ADD COLUMN consecutive_failures INTEGER NOT NULL DEFAULT 0",
    "ALTER TABLE stores ADD COLUMN last_alerted_fingerprint TEXT",
    "ALTER TABLE stores ADD COLUMN last_alerted_at TEXT",
    "ALTER TABLE partner_referrals ADD COLUMN payment_id TEXT",
    "ALTER TABLE telemetry_events ADD COLUMN meta_browser_event_id TEXT",
    "ALTER TABLE telemetry_events ADD COLUMN meta_server_event_id TEXT",
  ];
  for (const sql of migrations) {
    try {
      db.exec(sql);
    } catch {
      // Column already exists
    }
  }

  globalForSqlite.__pixelwardenLocalSqlite = db;
  return db;
}

export function hashPasswordScrypt(password: string): string {
  const salt = crypto.randomBytes(16).toString("hex");
  const derived = crypto.scryptSync(password.normalize("NFKC"), salt, 64, {
    N: 16384,
    r: 8,
    p: 1,
  });
  return `scrypt:${salt}:${derived.toString("hex")}`;
}

export function verifyPasswordScrypt(password: string, storedHash: string): boolean {
  const parts = storedHash.split(":");
  if (parts.length !== 3 || parts[0] !== "scrypt") return false;
  const [, salt, keyHex] = parts;
  const derived = crypto.scryptSync(password.normalize("NFKC"), salt, 64, {
    N: 16384,
    r: 8,
    p: 1,
  });
  const storedBuf = Buffer.from(keyHex, "hex");
  if (derived.length !== storedBuf.length) return false;
  return crypto.timingSafeEqual(derived, storedBuf);
}

const SESSION_SECRET =
  process.env.PIXELWARDEN_SESSION_SECRET ||
  crypto
    .createHash("sha256")
    .update(process.cwd() + "::pixelwarden-local-dev-secret-v1")
    .digest("hex");

export function signSessionToken(payload: { uid: string; email: string; exp: number }): string {
  const data = Buffer.from(JSON.stringify(payload)).toString("base64url");
  const sig = crypto.createHmac("sha256", SESSION_SECRET).update(data).digest("base64url");
  return `${data}.${sig}`;
}

export function verifySessionToken(
  token: string | undefined
): { uid: string; email: string; exp: number } | null {
  if (!token || !token.includes(".")) return null;
  const [data, sig] = token.split(".");
  if (!data || !sig) return null;
  const expected = crypto.createHmac("sha256", SESSION_SECRET).update(data).digest("base64url");
  const sigBuf = Buffer.from(sig);
  const expBuf = Buffer.from(expected);
  if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) {
    return null;
  }
  try {
    const parsed = JSON.parse(Buffer.from(data, "base64url").toString("utf8"));
    if (!parsed?.uid || !parsed?.exp || Date.now() > parsed.exp) return null;
    return parsed;
  } catch {
    return null;
  }
}
