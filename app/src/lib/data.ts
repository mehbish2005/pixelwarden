import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { cookies } from "next/headers";
import {
  createSupabaseServerClient,
  isSupabaseServerConfigured,
} from "./supabase/server";
import { createSupabaseAdminClient } from "./supabase/admin";
import {
  getLocalSqlite,
  hashPasswordScrypt,
  signSessionToken,
  verifyPasswordScrypt,
  verifySessionToken,
} from "./local-sqlite";
import { SAMPLE_AUDITS, enrichBugWithPlaybook } from "./bug-playbook";
import {
  computeCriticalFingerprint,
  didRetestVerifyBugStage,
  evaluateScanCoverage,
} from "./diagnostics";
import {
  PLAN_LIMITS,
  normalizePlanTier,
  type MonitoredStore,
  type PartnerReferral,
  type PlanTier,
  type PurchaseReconciliationRow,
  type PurchaseReconciliationStats,
  type ScanRecord,
  type ScanSummary,
  type SupportTicket,
  type TelemetryBug,
  type TelemetryEventKind,
  type UserProfile,
} from "./types";

export const LOCAL_SESSION_COOKIE = "pw_session";
export const REFERRAL_COOKIE = "pw_ref";
const LOCAL_PROOFS_DIR = path.resolve(process.cwd(), ".data/proofs");
const ON_DEMAND_LEASE_MS = 5 * 60 * 1000;
const SCHEDULED_LEASE_MS = 25 * 60 * 1000;

function requireCloudAdmin() {
  const admin = createSupabaseAdminClient();
  if (!admin) {
    throw new Error(
      "Cloud persistence error: SUPABASE_SERVICE_ROLE_KEY is required when Supabase cloud mode is enabled."
    );
  }
  return admin;
}

export function normalizeDomain(input: string): string {
  const cleaned = input
    .trim()
    .toLowerCase()
    .replace(/^https?:\/\//, "")
    .replace(/^www\./, "")
    .replace(/\/.*$/, "")
    .replace(/[:?#].*$/, "");
  return cleaned;
}

/**
 * Extracts a safe exact HTTP(S) target URL (preserving path and Shopify preview_theme_id query params)
 * when the user pastes a full URL instead of a bare domain. Returns null for bare root domains.
 */
export function extractExactTargetUrl(input: string): string | null {
  const raw = String(input || "").trim();
  if (!raw) return null;
  const hasPathOrQuery =
    /^(?:https?:\/\/)?[^/\s?#]+(?:\/[^\s]+|\?[^\s]+)/i.test(raw);
  if (!hasPathOrQuery) return null;
  try {
    const u = new URL(/^https?:\/\//i.test(raw) ? raw : `https://${raw}`);
    if (u.protocol !== "https:" && u.protocol !== "http:") return null;
    if ((u.pathname === "/" || u.pathname === "") && !u.search) return null;
    return u.href.slice(0, 600);
  } catch {
    return null;
  }
}

export function isValidDomain(domain: string): boolean {
  return /^[a-z0-9][a-z0-9-]{0,61}[a-z0-9]?\.[a-z]{2,12}(\.[a-z]{2,6})?$/.test(domain);
}

function generateId(prefix = ""): string {
  const rand = crypto.randomBytes(8).toString("hex");
  return prefix ? `${prefix}_${rand}` : rand;
}

function rowToProfile(row: Record<string, unknown>): UserProfile {
  const subId = row.razorpay_subscription_id ? String(row.razorpay_subscription_id) : null;
  const custId = row.razorpay_customer_id ? String(row.razorpay_customer_id) : null;
  const creatorGrant =
    subId === "creator_grant" ||
    custId === "creator_grant" ||
    Boolean(subId && subId.startsWith("grant_creator"));
  return {
    id: String(row.id),
    email: String(row.email),
    full_name: row.full_name ? String(row.full_name) : null,
    company_name: row.company_name ? String(row.company_name) : null,
    plan_tier: normalizePlanTier(row.plan_tier),
    plan_status: (row.plan_status as UserProfile["plan_status"]) || "active",
    store_limit: Number(row.store_limit ?? 0),
    razorpay_customer_id: custId,
    razorpay_subscription_id: subId,
    current_period_end: row.current_period_end ? String(row.current_period_end) : null,
    referred_by_code: row.referred_by_code ? String(row.referred_by_code) : null,
    is_partner: Boolean(row.is_partner),
    partner_code: row.partner_code ? String(row.partner_code) : null,
    creator_grant: creatorGrant,
    created_at: String(row.created_at),
  };
}

function parseIdList(raw: unknown): string[] {
  if (Array.isArray(raw)) {
    return [...new Set(raw.map((s) => String(s || "").trim()).filter(Boolean))];
  }
  const s = String(raw || "").trim();
  if (!s) return [];
  return [...new Set(s.split(/[\s,;]+/).map((x) => x.trim()).filter(Boolean))];
}

function serializeIdList(ids: string[] | undefined): string {
  if (!ids || ids.length === 0) return "";
  return [...new Set(ids.map((s) => s.trim()).filter(Boolean))].slice(0, 10).join(",");
}

export function normalizePinnedProductUrl(
  rawInput: string | null | undefined,
  domain: string
): { url: string | null; error?: string } {
  const raw = String(rawInput || "").trim();
  if (!raw) return { url: null };
  try {
    const candidate = raw.startsWith("http://") || raw.startsWith("https://")
      ? raw
      : `https://${domain}${raw.startsWith("/") ? "" : "/"}${raw}`;
    const u = new URL(candidate);
    if (u.protocol !== "https:" && u.protocol !== "http:") {
      return { url: null, error: "Pinned product URL must use https://." };
    }
    const cleanHost = u.hostname.replace(/^www\./i, "").toLowerCase();
    const cleanDomain = domain.replace(/^www\./i, "").toLowerCase();
    if (cleanHost !== cleanDomain && !cleanHost.endsWith(`.${cleanDomain}`)) {
      return {
        url: null,
        error: `Pinned product URL must be on ${domain}.`,
      };
    }
    return { url: u.href };
  } catch {
    return { url: null, error: "Enter a valid product URL on this store domain." };
  }
}

function rowToStore(row: Record<string, unknown>): MonitoredStore {
  return {
    id: String(row.id),
    user_id: String(row.user_id),
    domain: String(row.domain),
    label: String(row.label),
    alert_email: String(row.alert_email),
    alerts_enabled: Boolean(row.alerts_enabled),
    expected_ga4_ids: parseIdList(row.expected_ga4_ids),
    expected_meta_ids: parseIdList(row.expected_meta_ids),
    pinned_product_url: row.pinned_product_url ? String(row.pinned_product_url) : null,
    last_status: (row.last_status as MonitoredStore["last_status"]) || "pending",
    last_bug_count: Number(row.last_bug_count ?? 0),
    last_scan_id: row.last_scan_id ? String(row.last_scan_id) : null,
    last_scanned_at: row.last_scanned_at ? String(row.last_scanned_at) : null,
    last_attempt_at: row.last_attempt_at ? String(row.last_attempt_at) : null,
    consecutive_failures: Number(row.consecutive_failures ?? 0),
    last_alerted_fingerprint: row.last_alerted_fingerprint
      ? String(row.last_alerted_fingerprint)
      : null,
    last_alerted_at: row.last_alerted_at ? String(row.last_alerted_at) : null,
    created_at: String(row.created_at),
  };
}

/**
 * Normalizes Postgres TIMESTAMPTZ (`+00:00` / microseconds) and JS ISO-8601 (`Z`)
 * timestamps to a single canonical UTC millisecond ISO string so revision checks never
 * fail with `409 revision_mismatch` across Postgres vs Node formats.
 */
export function normalizeIsoTimestamp(ts?: string | null): string | null {
  const raw = String(ts || "").trim();
  if (!raw) return null;
  const ms = Date.parse(raw);
  if (!Number.isFinite(ms)) return raw;
  return new Date(ms).toISOString();
}

export function areRevisionsEqual(a?: string | null, b?: string | null): boolean {
  const rawA = String(a || "").trim();
  const rawB = String(b || "").trim();
  if (!rawA || !rawB) return false;
  const msA = Date.parse(rawA);
  const msB = Date.parse(rawB);
  if (Number.isFinite(msA) && Number.isFinite(msB)) {
    return msA === msB;
  }
  return rawA === rawB;
}

function rowToScan(row: Record<string, unknown>): ScanRecord {
  const summaryRaw = row.summary_json ?? row.summary;
  const bugsRaw = row.bugs_json ?? row.bugs;
  let summary: ScanSummary | null = null;
  let bugs: TelemetryBug[] = [];
  if (typeof summaryRaw === "string" && summaryRaw) {
    try {
      summary = JSON.parse(summaryRaw);
    } catch {
      summary = null;
    }
  } else if (summaryRaw && typeof summaryRaw === "object") {
    summary = summaryRaw as ScanSummary;
  }
  if (typeof bugsRaw === "string" && bugsRaw) {
    try {
      bugs = (JSON.parse(bugsRaw) as TelemetryBug[]).map(enrichBugWithPlaybook);
    } catch {
      bugs = [];
    }
  } else if (Array.isArray(bugsRaw)) {
    bugs = (bugsRaw as TelemetryBug[]).map(enrichBugWithPlaybook);
  }
  const isPrivate = Boolean(
    row.is_private ||
      summary?.isPrivate ||
      row.store_id ||
      (row.user_id && summary?.isPreviewUrl)
  );
  return {
    id: String(row.id),
    store_id: row.store_id ? String(row.store_id) : null,
    user_id: row.user_id ? String(row.user_id) : null,
    is_private: isPrivate,
    retest_of_scan_id: row.retest_of_scan_id ? String(row.retest_of_scan_id) : null,
    execution_mode:
      row.execution_mode === "scheduled" ? "scheduled" : "ondemand",
    lease_expires_at: row.lease_expires_at ? String(row.lease_expires_at) : null,
    domain: String(row.domain),
    status: (row.status as ScanRecord["status"]) || "queued",
    bug_count: Number(row.bug_count ?? 0),
    summary,
    bugs,
    proof_png_url: row.proof_png_url ? String(row.proof_png_url) : null,
    error_message: row.error_message ? String(row.error_message) : null,
    created_at: normalizeIsoTimestamp(String(row.created_at)) || String(row.created_at),
    completed_at: row.completed_at ? normalizeIsoTimestamp(String(row.completed_at)) : null,
  };
}

const SENSITIVE_PREVIEW_PARAMS = [
  "preview_theme_id",
  "pb",
  "key",
  "token",
  "_ab",
  "_fd",
  "_sc",
];

/**
 * Detects BOTH query-param Shopify draft previews (`?preview_theme_id=...`, `?pb=...`)
 * AND Shopify's current visitor preview hostname format (`*.shopifypreview.com`).
 */
export function isShopifyPreviewUrl(rawUrl?: string | null): boolean {
  const input = String(rawUrl || "").trim();
  if (!input) return false;
  try {
    const hasProto = /^https?:\/\//i.test(input);
    const u = new URL(hasProto ? input : `https://${input}`);
    const host = u.hostname.toLowerCase();
    if (host.endsWith(".shopifypreview.com") || host === "shopifypreview.com") {
      return true;
    }
    return Boolean(u.searchParams.get("preview_theme_id") || u.searchParams.get("pb"));
  } catch {
    return /\.shopifypreview\.com\b|[?&](?:preview_theme_id|pb)=/i.test(input);
  }
}

/**
 * Strips sensitive draft preview query tokens (e.g. Shopify `preview_theme_id`, `pb`, `key`)
 * AND token-bearing `*.shopifypreview.com` subdomains before exposing URLs to non-owner viewers.
 */
export function redactPreviewUrlParams(rawUrl: string): string {
  const input = String(rawUrl || "");
  if (!input) return input;
  const hasPreviewHost = /\.shopifypreview\.com\b/i.test(input);
  if (!input.includes("?") && !hasPreviewHost) return input;
  try {
    const hasProto = /^https?:\/\//i.test(input);
    const u = new URL(hasProto ? input : `https://${input}`);
    let mutated = false;
    if (u.hostname.toLowerCase().endsWith(".shopifypreview.com")) {
      u.hostname = "redacted.shopifypreview.com";
      mutated = true;
    }
    for (const p of SENSITIVE_PREVIEW_PARAMS) {
      if (u.searchParams.has(p)) {
        u.searchParams.delete(p);
        mutated = true;
      }
    }
    if (!mutated) return input;
    return hasProto ? u.toString() : `${u.host}${u.pathname}${u.search}`;
  } catch {
    return input
      .replace(/[a-z0-9-]+\.shopifypreview\.com/gi, "redacted.shopifypreview.com")
      .replace(
        /([?&](?:preview_theme_id|pb|key|token|_ab|_fd|_sc)=)[^&\s]+/gi,
        "$1[redacted]"
      );
  }
}

function getShareSigningSecret(): string {
  return (
    process.env.SCANNER_WEBHOOK_SECRET ||
    process.env.SESSION_SECRET ||
    process.env.SUPABASE_SERVICE_ROLE_KEY ||
    "pixelwarden-dev-share-secret"
  );
}

/**
 * Generates an explicit signed share token for sharing a private monitored or draft preview report.
 */
export function createReportShareToken(scanId: string): string {
  return crypto
    .createHmac("sha256", getShareSigningSecret())
    .update(`pw_share_v1:${scanId}`)
    .digest("hex")
    .slice(0, 32);
}

export function verifyReportShareToken(scanId: string, token?: string | null): boolean {
  if (!token || !scanId) return false;
  const expected = createReportShareToken(scanId);
  const a = Buffer.from(String(token).trim());
  const b = Buffer.from(expected);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

/**
 * Canonical privacy predicate (independent of live `stores` rows!):
 * Persisted `is_private` / `summary.isPrivate` ensures monitored reports stay private
 * even after a monitored store is deleted (`store_id -> NULL`) and retests inherit privacy.
 */
export function isScanPrivateReport(
  scan: Pick<ScanRecord, "store_id" | "user_id" | "summary" | "is_private">
): boolean {
  return Boolean(
    scan.is_private ||
      scan.summary?.isPrivate ||
      scan.store_id ||
      (scan.user_id && scan.summary?.isPreviewUrl)
  );
}

/**
 * Private-by-default report access gate:
 * - Private scans (persisted `is_private`/`summary.isPrivate`, monitored store scans,
 *   private retests, and authenticated draft preview scans) require either the authenticated
 *   owner OR an explicit signed share token (`?share=...`).
 * - Anonymous public homepage checks remain accessible via their scan ID, with preview
 *   tokens redacted for non-owners.
 */
export function canAccessScanReport(
  scan: ScanRecord,
  viewerUserId?: string | null,
  shareToken?: string | null
): boolean {
  if (viewerUserId && scan.user_id && viewerUserId === scan.user_id) {
    return true;
  }
  if (!isScanPrivateReport(scan)) return true;
  return verifyReportShareToken(scan.id, shareToken);
}

/**
 * Separate baseline authorization for Fix Receipt views:
 * NEVER exposes a private baseline scan's findings inside a public report or to an unauthorized viewer!
 * Allows viewing the baseline ONLY if the viewer is directly authorized for the baseline itself,
 * OR holds a valid share token for a PRIVATE retest linked to that same owner's baseline.
 */
export function canAccessBaselineForRetest(
  retestScan: ScanRecord,
  baselineScan: ScanRecord,
  viewerUserId?: string | null,
  retestShareToken?: string | null,
  baselineShareToken?: string | null
): boolean {
  if (canAccessScanReport(baselineScan, viewerUserId, baselineShareToken)) {
    return true;
  }
  if (
    isScanPrivateReport(retestScan) &&
    verifyReportShareToken(retestScan.id, retestShareToken) &&
    retestScan.retest_of_scan_id === baselineScan.id &&
    (!baselineScan.user_id || retestScan.user_id === baselineScan.user_id)
  ) {
    return true;
  }
  return false;
}

/**
 * Redacts internal owner/store identifiers AND sensitive Shopify draft preview query tokens
 * from shareable public report payloads whenever the viewer is not the authenticated owner.
 * Always routes `proof_png_url` through the access-controlled same-origin `/api/proofs/<id>`
 * endpoint so raw Supabase Storage URLs or private bucket locators are never exposed.
 */
export function toPublicScanDto(
  scan: ScanRecord,
  viewerUserId?: string | null
): ScanRecord {
  const safeProofUrl = scan.proof_png_url ? `/api/proofs/${scan.id}` : null;
  const isOwner = Boolean(viewerUserId && scan.user_id && viewerUserId === scan.user_id);
  if (isOwner) {
    return {
      ...scan,
      proof_png_url: safeProofUrl,
    };
  }

  const summary = scan.summary
    ? {
        ...scan.summary,
        targetUrl: scan.summary.targetUrl
          ? redactPreviewUrlParams(scan.summary.targetUrl)
          : scan.summary.targetUrl,
        productUrl: scan.summary.productUrl
          ? redactPreviewUrlParams(scan.summary.productUrl)
          : scan.summary.productUrl,
        checkoutUrl: scan.summary.checkoutUrl
          ? redactPreviewUrlParams(scan.summary.checkoutUrl)
          : scan.summary.checkoutUrl,
        secondaryPageUrl: scan.summary.secondaryPageUrl
          ? redactPreviewUrlParams(scan.summary.secondaryPageUrl)
          : scan.summary.secondaryPageUrl,
        ga4SampleHits: (scan.summary.ga4SampleHits || []).map(redactPreviewUrlParams),
        metaSampleHits: (scan.summary.metaSampleHits || []).map(redactPreviewUrlParams),
        extraSampleHits: (scan.summary.extraSampleHits || []).map(redactPreviewUrlParams),
      }
    : null;

  const bugs = (scan.bugs || []).map((b) => ({
    ...b,
    url: b.url ? redactPreviewUrlParams(b.url) : b.url,
  }));

  const safeDomain = scan.domain.toLowerCase().endsWith(".shopifypreview.com")
    ? "redacted.shopifypreview.com"
    : scan.domain;

  return {
    ...scan,
    domain: safeDomain,
    user_id: null,
    store_id: null,
    proof_png_url: safeProofUrl,
    summary,
    bugs,
  };
}

/* ============================================================================
 * AUTHENTICATION (Dynamic Enterprise Postgres via Supabase OR Local SQLite)
 * ============================================================================ */

export async function getCurrentUser(): Promise<UserProfile | null> {
  if (isSupabaseServerConfigured()) {
    const supabase = await createSupabaseServerClient();
    if (!supabase) return null;
    const {
      data: { user },
    } = await supabase.auth.getUser();
    if (!user) return null;

    const { data: profile } = await supabase
      .from("profiles")
      .select("*")
      .eq("id", user.id)
      .single();

    if (profile) return rowToProfile(profile);

    // Defensive auto-provision if trigger hasn't populated yet
    const cookieStore = await cookies();
    const ref = cookieStore.get(REFERRAL_COOKIE)?.value || null;
    const admin = createSupabaseAdminClient();
    const client = admin || supabase;
    const { data: created } = await client
      .from("profiles")
      .upsert({
        id: user.id,
        email: user.email!,
        full_name: user.user_metadata?.full_name || user.user_metadata?.name || null,
        plan_tier: "free",
        plan_status: "active",
        store_limit: 0,
        referred_by_code: ref,
      })
      .select("*")
      .single();

    return created ? rowToProfile(created) : null;
  }

  // Local SQLite verification (HTTP-only signed cookie)
  const cookieStore = await cookies();
  const token = cookieStore.get(LOCAL_SESSION_COOKIE)?.value;
  const session = verifySessionToken(token);
  if (!session) return null;

  const db = getLocalSqlite();
  const row = db
    .prepare("SELECT * FROM profiles WHERE id = ?")
    .get(session.uid) as Record<string, unknown> | undefined;
  return row ? rowToProfile(row) : null;
}

export async function registerUser(params: {
  email: string;
  password: string;
  fullName?: string;
  companyName?: string;
  referredByCode?: string | null;
  nextPath?: string | null;
}): Promise<{ user?: UserProfile; requiresEmailConfirmation?: boolean; error?: string }> {
  const email = params.email.trim().toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    return { error: "Please enter a valid work email address." };
  }
  if (!params.password || params.password.length < 8) {
    return { error: "Password must be at least 8 characters long." };
  }

  if (isSupabaseServerConfigured()) {
    const supabase = await createSupabaseServerClient();
    if (!supabase) return { error: "Authentication service unavailable." };
    const appUrl = (
      process.env.NEXT_PUBLIC_APP_URL || "http://localhost:3000"
    )
      .trim()
      .replace(/\/+$/, "");
    const rawNext = String(params.nextPath || "/dashboard").trim();
    const safeNext =
      rawNext.startsWith("/") && !rawNext.startsWith("//") && !rawNext.includes("\\")
        ? rawNext
        : "/dashboard";
    const { data, error } = await supabase.auth.signUp({
      email,
      password: params.password,
      options: {
        emailRedirectTo: `${appUrl}/auth/callback?next=${encodeURIComponent(safeNext)}`,
        data: {
          full_name: params.fullName?.trim() || null,
          company_name: params.companyName?.trim() || null,
          referred_by_code: params.referredByCode || null,
        },
      },
    });
    if (error) return { error: error.message };
    if (!data.user) return { error: "Could not create account." };
    if (Array.isArray(data.user.identities) && data.user.identities.length === 0) {
      return {
        error: "An account with this email already exists. Please sign in or reset your password.",
      };
    }

    const requiresEmailConfirmation = !data.session;
    const profile = data.session ? await getCurrentUser() : null;
    return {
      requiresEmailConfirmation,
      user:
        profile || {
          id: data.user.id,
          email,
          full_name: params.fullName?.trim() || null,
          company_name: params.companyName?.trim() || null,
          plan_tier: "free",
          plan_status: "active",
          store_limit: 0,
          razorpay_customer_id: null,
          razorpay_subscription_id: null,
          current_period_end: null,
          referred_by_code: params.referredByCode || null,
          is_partner: false,
          partner_code: null,
          created_at: new Date().toISOString(),
        },
    };
  }

  // Local SQLite dynamic account creation (per-user salted scrypt hash)
  const db = getLocalSqlite();
  const existing = db.prepare("SELECT id FROM auth_users WHERE email = ?").get(email);
  if (existing) {
    return { error: "An account with this email already exists. Please sign in." };
  }

  const uid = crypto.randomUUID();
  const now = new Date().toISOString();
  const passHash = hashPasswordScrypt(params.password);

  db.prepare(
    "INSERT INTO auth_users (id, email, password_hash, email_verified, created_at) VALUES (?, ?, ?, 1, ?)"
  ).run(uid, email, passHash, now);

  db.prepare(
    `INSERT INTO profiles
     (id, email, full_name, company_name, plan_tier, plan_status, store_limit, referred_by_code, is_partner, created_at)
     VALUES (?, ?, ?, ?, 'free', 'active', 0, ?, 0, ?)`
  ).run(
    uid,
    email,
    params.fullName?.trim() || null,
    params.companyName?.trim() || null,
    params.referredByCode || null,
    now
  );

  const token = signSessionToken({
    uid,
    email,
    exp: Date.now() + 7 * 24 * 60 * 60 * 1000,
  });
  const isHttps = (process.env.NEXT_PUBLIC_APP_URL || "").startsWith("https://");
  const cookieStore = await cookies();
  cookieStore.set(LOCAL_SESSION_COOKIE, token, {
    httpOnly: true,
    sameSite: "lax",
    secure: isHttps,
    path: "/",
    maxAge: 7 * 24 * 60 * 60,
  });

  const row = db.prepare("SELECT * FROM profiles WHERE id = ?").get(uid) as Record<string, unknown>;
  return { user: rowToProfile(row) };
}

export async function loginUser(params: {
  email: string;
  password: string;
}): Promise<{ user?: UserProfile; error?: string }> {
  const email = params.email.trim().toLowerCase();
  if (!email || !params.password) {
    return { error: "Please enter both your email and password." };
  }

  if (isSupabaseServerConfigured()) {
    const supabase = await createSupabaseServerClient();
    if (!supabase) return { error: "Authentication service unavailable." };
    const { error } = await supabase.auth.signInWithPassword({
      email,
      password: params.password,
    });
    if (error) return { error: "Invalid email or password." };
    const user = await getCurrentUser();
    return user ? { user } : { error: "Session could not be established." };
  }

  const db = getLocalSqlite();
  const authRow = db
    .prepare("SELECT id, email, password_hash FROM auth_users WHERE email = ?")
    .get(email) as { id: string; email: string; password_hash: string } | undefined;

  if (!authRow || !verifyPasswordScrypt(params.password, authRow.password_hash)) {
    return { error: "Invalid email or password." };
  }

  const token = signSessionToken({
    uid: authRow.id,
    email: authRow.email,
    exp: Date.now() + 7 * 24 * 60 * 60 * 1000,
  });
  const isHttps = (process.env.NEXT_PUBLIC_APP_URL || "").startsWith("https://");
  const cookieStore = await cookies();
  cookieStore.set(LOCAL_SESSION_COOKIE, token, {
    httpOnly: true,
    sameSite: "lax",
    secure: isHttps,
    path: "/",
    maxAge: 7 * 24 * 60 * 60,
  });

  const profileRow = db
    .prepare("SELECT * FROM profiles WHERE id = ?")
    .get(authRow.id) as Record<string, unknown>;
  return { user: rowToProfile(profileRow) };
}

export async function logoutUser(): Promise<void> {
  if (isSupabaseServerConfigured()) {
    const supabase = await createSupabaseServerClient();
    await supabase?.auth.signOut();
    return;
  }
  const cookieStore = await cookies();
  cookieStore.delete(LOCAL_SESSION_COOKIE);
}

/**
 * Generates a single-use cryptographic password reset token in local SQLite mode
 * (stored strictly as a SHA-256 digest with a 30-minute expiration window).
 */
export function createLocalPasswordResetToken(emailInput: string): {
  token: string | null;
  expiresAt: string | null;
} {
  if (isSupabaseServerConfigured()) {
    throw new Error("Local reset tokens are disabled in Supabase cloud mode.");
  }
  const email = emailInput.trim().toLowerCase();
  const db = getLocalSqlite();
  const user = db
    .prepare("SELECT id FROM auth_users WHERE email = ?")
    .get(email) as { id?: string } | undefined;
  if (!user?.id) return { token: null, expiresAt: null };

  const token = crypto.randomBytes(32).toString("hex");
  const tokenHash = crypto.createHash("sha256").update(token).digest("hex");
  const expiresAt = new Date(Date.now() + 30 * 60 * 1000).toISOString();
  db.prepare(
    "UPDATE auth_users SET reset_token = ?, reset_token_expires = ? WHERE id = ?"
  ).run(tokenHash, expiresAt, user.id);

  return { token, expiresAt };
}

/**
 * Completes a local SQLite password reset using a verified single-use token,
 * replacing the salted scrypt hash and revoking token reuse immediately.
 */
export function completeLocalPasswordReset(params: {
  token: string;
  newPassword: string;
}): { ok: boolean; error?: string } {
  if (isSupabaseServerConfigured()) {
    return { ok: false, error: "Use cloud recovery session to update password." };
  }
  const rawToken = params.token.trim();
  if (!/^[a-f0-9]{64}$/i.test(rawToken)) {
    return { ok: false, error: "Invalid or expired password reset link." };
  }
  if (!params.newPassword || params.newPassword.length < 8) {
    return { ok: false, error: "New password must be at least 8 characters long." };
  }

  const tokenHash = crypto.createHash("sha256").update(rawToken).digest("hex");
  const db = getLocalSqlite();
  const row = db
    .prepare(
      "SELECT id, reset_token_expires FROM auth_users WHERE reset_token = ?"
    )
    .get(tokenHash) as { id?: string; reset_token_expires?: string } | undefined;

  if (!row?.id || !row.reset_token_expires) {
    return { ok: false, error: "Invalid or expired password reset link." };
  }
  if (Date.now() > Date.parse(row.reset_token_expires)) {
    db.prepare(
      "UPDATE auth_users SET reset_token = NULL, reset_token_expires = NULL WHERE id = ?"
    ).run(row.id);
    return { ok: false, error: "This password reset link has expired. Request a new one." };
  }

  const nextHash = hashPasswordScrypt(params.newPassword);
  db.prepare(
    "UPDATE auth_users SET password_hash = ?, reset_token = NULL, reset_token_expires = NULL WHERE id = ?"
  ).run(nextHash, row.id);
  return { ok: true };
}

/* ============================================================================
 * STORES (Server-side + Database-enforced Plan Quotas)
 * ============================================================================ */

export async function listUserStores(userId: string): Promise<MonitoredStore[]> {
  if (isSupabaseServerConfigured()) {
    const supabase = await createSupabaseServerClient();
    if (!supabase) return [];
    const { data } = await supabase
      .from("stores")
      .select("*")
      .eq("user_id", userId)
      .order("created_at", { ascending: false });
    return (data || []).map((r) => rowToStore(r as Record<string, unknown>));
  }
  const db = getLocalSqlite();
  const rows = db
    .prepare("SELECT * FROM stores WHERE user_id = ? ORDER BY created_at DESC")
    .all(userId) as Record<string, unknown>[];
  return rows.map(rowToStore);
}

export async function getMonitoredStoreById(storeId: string): Promise<MonitoredStore | null> {
  if (!storeId) return null;
  if (isSupabaseServerConfigured()) {
    const admin = createSupabaseAdminClient();
    const client = admin || (await createSupabaseServerClient());
    if (!client) return null;
    const { data } = await client.from("stores").select("*").eq("id", storeId).single();
    return data ? rowToStore(data as Record<string, unknown>) : null;
  }
  const db = getLocalSqlite();
  const row = db.prepare("SELECT * FROM stores WHERE id = ?").get(storeId) as
    | Record<string, unknown>
    | undefined;
  return row ? rowToStore(row) : null;
}

export async function addMonitoredStore(params: {
  user: UserProfile;
  domain: string;
  label?: string;
  alertEmail?: string;
  expectedGa4Ids?: string[];
  expectedMetaIds?: string[];
  pinnedProductUrl?: string | null;
}): Promise<{ store?: MonitoredStore; error?: string; code?: string }> {
  const domain = normalizeDomain(params.domain);
  if (!isValidDomain(domain)) {
    return { error: "Enter a valid store domain (e.g. yourbrand.com)." };
  }

  const pinnedCheck = normalizePinnedProductUrl(params.pinnedProductUrl, domain);
  if (pinnedCheck.error) {
    return { error: pinnedCheck.error };
  }

  const existing = await listUserStores(params.user.id);
  const limit = PLAN_LIMITS[params.user.plan_tier].storeLimit;

  if (limit === 0) {
    return {
      error:
        "Scheduled monitoring requires Starter ($49/mo), Agency ($99/mo), or Scale ($299/mo). Upgrade in Billing to add monitored stores.",
      code: "UPGRADE_REQUIRED",
    };
  }
  if (existing.length >= limit) {
    return {
      error: `Plan limit reached (${existing.length}/${limit} monitored stores). Upgrade to Agency ($99/mo · 15 stores) or Scale ($299/mo · 50 stores) in Billing.`,
      code: "QUOTA_EXCEEDED",
    };
  }
  if (existing.some((s) => s.domain === domain)) {
    return { error: `${domain} is already in your monitored stores.` };
  }

  const id = generateId("st");
  const now = new Date().toISOString();
  const label = params.label?.trim() || domain;
  const alertEmail = params.alertEmail?.trim().toLowerCase() || params.user.email;
  const expGa4 = serializeIdList(params.expectedGa4Ids);
  const expMeta = serializeIdList(params.expectedMetaIds);

  if (isSupabaseServerConfigured()) {
    const supabase = await createSupabaseServerClient();
    if (!supabase) return { error: "Database unavailable." };
    const { data, error } = await supabase
      .from("stores")
      .insert({
        id,
        user_id: params.user.id,
        domain,
        label,
        alert_email: alertEmail,
        alerts_enabled: true,
        expected_ga4_ids: expGa4,
        expected_meta_ids: expMeta,
        pinned_product_url: pinnedCheck.url,
        last_status: "pending",
        last_bug_count: 0,
      })
      .select("*")
      .single();
    if (error) return { error: error.message };
    return { store: rowToStore(data as Record<string, unknown>) };
  }

  const db = getLocalSqlite();
  db.prepare(
    `INSERT INTO stores (id, user_id, domain, label, alert_email, alerts_enabled, expected_ga4_ids, expected_meta_ids, pinned_product_url, last_status, last_bug_count, created_at)
     VALUES (?, ?, ?, ?, ?, 1, ?, ?, ?, 'pending', 0, ?)`
  ).run(
    id,
    params.user.id,
    domain,
    label,
    alertEmail,
    expGa4,
    expMeta,
    pinnedCheck.url,
    now
  );

  const row = db.prepare("SELECT * FROM stores WHERE id = ?").get(id) as Record<string, unknown>;
  return { store: rowToStore(row) };
}

export async function removeMonitoredStore(userId: string, storeId: string): Promise<boolean> {
  if (isSupabaseServerConfigured()) {
    const supabase = await createSupabaseServerClient();
    if (!supabase) return false;
    // Before ON DELETE SET NULL clears `scans.store_id`, lock `summary_json.isPrivate = true`
    // on every historical scan for this store AND migrate any legacy public-bucket PNGs!
    try {
      const admin = requireCloudAdmin();
      const { data: storeRow } = await admin
        .from("stores")
        .select("id")
        .eq("id", storeId)
        .eq("user_id", userId)
        .single();
      if (storeRow) {
        const { data: linkedScans } = await admin
          .from("scans")
          .select("*")
          .eq("store_id", storeId);
        for (const rawRow of linkedScans || []) {
          const scan = rowToScan(rawRow as Record<string, unknown>);
          const nextSummary = {
            ...(scan.summary || ({} as Partial<ScanSummary>)),
            isPrivate: true,
          };
          const { error: lockErr } = await admin
            .from("scans")
            .update({ is_private: true, summary_json: nextSummary })
            .eq("id", scan.id);
          if (lockErr && /is_private/i.test(lockErr.message)) {
            await admin
              .from("scans")
              .update({ summary_json: nextSummary })
              .eq("id", scan.id);
          }
          await migrateLegacyPrivateProofPng({ ...scan, is_private: true, summary: nextSummary as ScanSummary }).catch(
            () => {}
          );
        }
      }
    } catch {
      // Never block store removal if opportunistic pre-lock hits transient error; new scans already persist isPrivate=true
    }
    const { error } = await supabase
      .from("stores")
      .delete()
      .eq("id", storeId)
      .eq("user_id", userId);
    return !error;
  }

  const db = getLocalSqlite();
  // Lock privacy independently on all historical scans BEFORE ON DELETE SET NULL runs!
  const linkedRows = db
    .prepare("SELECT id, summary_json FROM scans WHERE store_id = ? AND user_id = ?")
    .all(storeId, userId) as Array<{ id: string; summary_json: string | null }>;
  const lockStmt = db.prepare(
    "UPDATE scans SET is_private = 1, summary_json = ? WHERE id = ?"
  );
  for (const r of linkedRows) {
    let parsed: Record<string, unknown> = {};
    if (r.summary_json) {
      try {
        parsed = JSON.parse(r.summary_json);
      } catch {}
    }
    parsed.isPrivate = true;
    lockStmt.run(JSON.stringify(parsed), r.id);
  }
  const res = db
    .prepare("DELETE FROM stores WHERE id = ? AND user_id = ?")
    .run(storeId, userId);
  return Number(res.changes) > 0;
}

export async function updateMonitoredStore(params: {
  userId: string;
  storeId: string;
  alertsEnabled?: boolean;
  alertEmail?: string;
  label?: string;
  expectedGa4Ids?: string[];
  expectedMetaIds?: string[];
  pinnedProductUrl?: string | null;
}): Promise<{ store?: MonitoredStore; error?: string }> {
  if (
    params.alertEmail !== undefined &&
    !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(params.alertEmail.trim().toLowerCase())
  ) {
    return { error: "Enter a valid alert email address." };
  }

  if (isSupabaseServerConfigured()) {
    const supabase = await createSupabaseServerClient();
    if (!supabase) return { error: "Database unavailable." };

    const { data: existing } = await supabase
      .from("stores")
      .select("domain")
      .eq("id", params.storeId)
      .eq("user_id", params.userId)
      .single();
    if (!existing) return { error: "Store not found." };

    const updateObj: Record<string, unknown> = {};
    if (params.alertsEnabled !== undefined) updateObj.alerts_enabled = params.alertsEnabled;
    if (params.alertEmail !== undefined) updateObj.alert_email = params.alertEmail.trim().toLowerCase();
    if (params.label !== undefined) updateObj.label = params.label.trim().slice(0, 80);
    if (params.expectedGa4Ids !== undefined)
      updateObj.expected_ga4_ids = serializeIdList(params.expectedGa4Ids);
    if (params.expectedMetaIds !== undefined)
      updateObj.expected_meta_ids = serializeIdList(params.expectedMetaIds);
    if (params.pinnedProductUrl !== undefined) {
      const check = normalizePinnedProductUrl(params.pinnedProductUrl, String(existing.domain));
      if (check.error) return { error: check.error };
      updateObj.pinned_product_url = check.url;
    }

    const { data, error } = await supabase
      .from("stores")
      .update(updateObj)
      .eq("id", params.storeId)
      .eq("user_id", params.userId)
      .select("*")
      .single();
    if (error || !data) return { error: "Store not found." };
    return { store: rowToStore(data as Record<string, unknown>) };
  }

  const db = getLocalSqlite();
  const current = db
    .prepare("SELECT * FROM stores WHERE id = ? AND user_id = ?")
    .get(params.storeId, params.userId) as Record<string, unknown> | undefined;
  if (!current) return { error: "Store not found." };

  const domain = String(current.domain);
  const nextAlerts =
    params.alertsEnabled !== undefined
      ? params.alertsEnabled
        ? 1
        : 0
      : Number(current.alerts_enabled);
  const nextEmail =
    params.alertEmail !== undefined
      ? params.alertEmail.trim().toLowerCase()
      : String(current.alert_email);
  const nextLabel =
    params.label !== undefined
      ? params.label.trim().slice(0, 80) || domain
      : String(current.label);
  const nextExpGa4 =
    params.expectedGa4Ids !== undefined
      ? serializeIdList(params.expectedGa4Ids)
      : String(current.expected_ga4_ids || "");
  const nextExpMeta =
    params.expectedMetaIds !== undefined
      ? serializeIdList(params.expectedMetaIds)
      : String(current.expected_meta_ids || "");

  let nextPinned = current.pinned_product_url ? String(current.pinned_product_url) : null;
  if (params.pinnedProductUrl !== undefined) {
    const check = normalizePinnedProductUrl(params.pinnedProductUrl, domain);
    if (check.error) return { error: check.error };
    nextPinned = check.url;
  }

  db.prepare(
    `UPDATE stores
     SET alerts_enabled = ?, alert_email = ?, label = ?, expected_ga4_ids = ?, expected_meta_ids = ?, pinned_product_url = ?
     WHERE id = ? AND user_id = ?`
  ).run(
    nextAlerts,
    nextEmail,
    nextLabel,
    nextExpGa4,
    nextExpMeta,
    nextPinned,
    params.storeId,
    params.userId
  );

  const updated = db
    .prepare("SELECT * FROM stores WHERE id = ? AND user_id = ?")
    .get(params.storeId, params.userId) as Record<string, unknown>;
  return { store: rowToStore(updated) };
}

export async function recordPartnerClick(partnerCode: string): Promise<void> {
  const clean = partnerCode.trim().toLowerCase();
  if (!/^[a-z0-9_-]{3,24}$/.test(clean)) return;

  if (isSupabaseServerConfigured()) {
    const admin = createSupabaseAdminClient();
    if (!admin) return;
    await admin.from("partner_clicks").insert({
      id: generateId("clk"),
      partner_code: clean,
    });
    return;
  }

  const db = getLocalSqlite();
  db.prepare("INSERT INTO partner_clicks (id, partner_code, created_at) VALUES (?, ?, ?)").run(
    generateId("clk"),
    clean,
    new Date().toISOString()
  );
}

/* ============================================================================
 * SCANS (Public Free Hero Audits + Protected Store Scans + Recurring Cron)
 * ============================================================================ */

async function recoverStaleScanIfNeeded(scan: ScanRecord): Promise<ScanRecord> {
  if (scan.status !== "queued" && scan.status !== "running") {
    return scan;
  }

  // Respect explicit worker lease expiration so active scheduled batches (up to 25m)
  // are NEVER prematurely marked failed by a 5-minute dashboard read.
  const leaseMs = scan.lease_expires_at
    ? Date.parse(scan.lease_expires_at)
    : Date.parse(scan.created_at) +
      (scan.execution_mode === "scheduled" ? SCHEDULED_LEASE_MS : ON_DEMAND_LEASE_MS);

  if (!Number.isFinite(leaseMs) || Date.now() <= leaseMs) {
    return scan;
  }

  const timeoutMsg =
    "Browser scan lease expired waiting for the headless runner to finish. Click Re-run or Scan to retry.";
  await updateScanRecord(scan.id, {
    status: "failed",
    errorMessage: timeoutMsg,
    storeId: scan.store_id,
    domain: scan.domain,
  });

  return {
    ...scan,
    status: "failed",
    error_message: timeoutMsg,
    completed_at: new Date().toISOString(),
  };
}

export async function hasActiveStoreScan(storeId: string): Promise<boolean> {
  const nowIso = new Date().toISOString();
  if (isSupabaseServerConfigured()) {
    const admin = requireCloudAdmin();
    const { data, error } = await admin
      .from("scans")
      .select("id, created_at, execution_mode, lease_expires_at")
      .eq("store_id", storeId)
      .in("status", ["queued", "running"])
      .limit(5);
    if (error) throw new Error(`Cloud scan lock lookup failed: ${error.message}`);
    const nowMs = Date.now();
    return (data || []).some((row) => {
      const leaseMs = row.lease_expires_at
        ? Date.parse(String(row.lease_expires_at))
        : Date.parse(String(row.created_at)) +
          (row.execution_mode === "scheduled" ? SCHEDULED_LEASE_MS : ON_DEMAND_LEASE_MS);
      return Number.isFinite(leaseMs) && leaseMs > nowMs;
    });
  }

  const db = getLocalSqlite();
  const row = db
    .prepare(
      `SELECT id FROM scans
       WHERE store_id = ?
         AND status IN ('queued', 'running')
         AND (lease_expires_at IS NULL OR lease_expires_at > ?)
       LIMIT 1`
    )
    .get(storeId, nowIso);
  return Boolean(row);
}

export async function createScanRecord(params: {
  domain: string;
  userId?: string | null;
  triggeredByUserId?: string | null;
  storeId?: string | null;
  isPrivate?: boolean;
  requesterIp?: string | null;
  retestOfScanId?: string | null;
  executionMode?: "ondemand" | "scheduled";
  initialStatus?: ScanRecord["status"];
  targetUrl?: string | null;
}): Promise<ScanRecord> {
  const id = generateId("rpt");
  const domain = normalizeDomain(params.domain);
  const nowMs = Date.now();
  const now = new Date(nowMs).toISOString();
  const initialStatus = params.initialStatus || "queued";
  const executionMode = params.executionMode || "ondemand";
  const leaseExpiresAt = new Date(
    nowMs + (executionMode === "scheduled" ? SCHEDULED_LEASE_MS : ON_DEMAND_LEASE_MS)
  ).toISOString();

  const isPreviewUrl =
    isShopifyPreviewUrl(params.targetUrl) || isShopifyPreviewUrl(domain);

  // Persist privacy independently of `stores` right at creation so deleting a store
  // (`store_id -> NULL`), failing a scan, or retesting from a shared link can NEVER make a private report public!
  const isPrivate = Boolean(
    params.isPrivate || params.storeId || (params.userId && isPreviewUrl)
  );

  // Persist initial targetUrl, preview flag, retest launcher & independent privacy inside summary_json right at creation
  let initialSummary: Partial<ScanSummary> | null = null;
  if (params.targetUrl || isPreviewUrl || isPrivate || params.triggeredByUserId) {
    initialSummary = {
      ...(params.targetUrl
        ? { targetUrl: params.targetUrl, isPreviewUrl }
        : isPreviewUrl
          ? { targetUrl: `https://${domain}`, isPreviewUrl: true }
          : {}),
      ...(isPrivate ? { isPrivate: true } : {}),
      ...(params.triggeredByUserId ? { triggeredByUserId: params.triggeredByUserId } : {}),
      ga4Ids: [],
      metaIds: [],
      tiktokIds: [],
      ga4HitCount: 0,
      metaHitCount: 0,
      tiktokHitCount: 0,
      atcConfirmed: false,
      atcMethod: "Pending",
      consentAccepted: "",
      productUrl: "",
      ga4SampleHits: [],
      metaSampleHits: [],
      warnings: [],
    };
  }

  if (isSupabaseServerConfigured()) {
    const admin = requireCloudAdmin();
    const baseInsert = {
      id,
      domain,
      user_id: params.userId || null,
      store_id: params.storeId || null,
      requester_ip: params.requesterIp || null,
      retest_of_scan_id: params.retestOfScanId || null,
      execution_mode: executionMode,
      lease_expires_at: leaseExpiresAt,
      status: initialStatus,
      bug_count: 0,
      summary_json: initialSummary,
      bugs_json: [],
    };
    let { data, error } = await admin
      .from("scans")
      .insert({ ...baseInsert, is_private: isPrivate })
      .select("*")
      .single();
    if (error && /is_private/i.test(error.message)) {
      const retry = await admin
        .from("scans")
        .insert(baseInsert)
        .select("*")
        .single();
      data = retry.data;
      error = retry.error;
    }
    if (error || !data) {
      throw new Error(
        `Cloud scan persistence failed: ${error?.message || "No row returned"}`
      );
    }
    return rowToScan(data as Record<string, unknown>);
  }

  const db = getLocalSqlite();
  db.prepare(
    `INSERT INTO scans (id, store_id, user_id, is_private, requester_ip, retest_of_scan_id, execution_mode, lease_expires_at, domain, status, bug_count, summary_json, bugs_json, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, '[]', ?)`
  ).run(
    id,
    params.storeId || null,
    params.userId || null,
    isPrivate ? 1 : 0,
    params.requesterIp || null,
    params.retestOfScanId || null,
    executionMode,
    leaseExpiresAt,
    domain,
    initialStatus,
    initialSummary ? JSON.stringify(initialSummary) : null,
    now
  );

  const row = db.prepare("SELECT * FROM scans WHERE id = ?").get(id) as Record<string, unknown>;
  return rowToScan(row);
}

/**
 * Persistent rolling 24-hour audit counter backed by Postgres/SQLite so the
 * advertised "3 live audits / day" Free quota is enforced reliably across restarts
 * and serverless instances.
 */
export async function countRecentScans24h(params: {
  userId?: string | null;
  requesterIp?: string | null;
}): Promise<number> {
  const sinceIso = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();

  if (isSupabaseServerConfigured()) {
    const admin = requireCloudAdmin();

    if (params.userId) {
      const { count, error } = await admin
        .from("scans")
        .select("id", { count: "exact" })
        .eq("user_id", params.userId)
        .eq("execution_mode", "ondemand")
        .gte("created_at", sinceIso)
        .limit(1);
      if (error) {
        const detail = [error.code, error.message, error.details, error.hint]
          .filter(Boolean)
          .join(" | ");
        throw new Error(`Cloud quota check failed: ${detail || "unknown Supabase error"}`);
      }
      return count || 0;
    }

    if (params.requesterIp) {
      const { count, error } = await admin
        .from("scans")
        .select("id", { count: "exact" })
        .eq("requester_ip", params.requesterIp)
        .eq("execution_mode", "ondemand")
        .gte("created_at", sinceIso)
        .limit(1);
      if (error) {
        const detail = [error.code, error.message, error.details, error.hint]
          .filter(Boolean)
          .join(" | ");
        throw new Error(`Cloud quota check failed: ${detail || "unknown Supabase error"}`);
      }
      return count || 0;
    }
    return 0;
  }

  const db = getLocalSqlite();
  if (params.userId) {
    const row = db
      .prepare(
        "SELECT COUNT(*) as c FROM scans WHERE user_id = ? AND execution_mode = 'ondemand' AND created_at >= ?"
      )
      .get(params.userId, sinceIso) as { c: number } | undefined;
    return Number(row?.c || 0);
  }
  if (params.requesterIp) {
    const row = db
      .prepare(
        "SELECT COUNT(*) as c FROM scans WHERE requester_ip = ? AND execution_mode = 'ondemand' AND created_at >= ?"
      )
      .get(params.requesterIp, sinceIso) as { c: number } | undefined;
    return Number(row?.c || 0);
  }
  return 0;
}

export async function countRetestsForBaseline(baselineScanId: string): Promise<number> {
  if (!baselineScanId) return 0;
  if (isSupabaseServerConfigured()) {
    const admin = requireCloudAdmin();
    const { count, error } = await admin
      .from("scans")
      .select("id", { count: "exact" })
      .eq("retest_of_scan_id", baselineScanId)
      .limit(1);
    if (error) return 1; // fail closed on complimentary retest check
    return count || 0;
  }
  const db = getLocalSqlite();
  const row = db
    .prepare("SELECT COUNT(*) as c FROM scans WHERE retest_of_scan_id = ?")
    .get(baselineScanId) as { c: number } | undefined;
  return Number(row?.c || 0);
}

export async function getScanRecord(scanId: string): Promise<ScanRecord | null> {
  if (SAMPLE_AUDITS[scanId]) {
    return SAMPLE_AUDITS[scanId];
  }

  if (isSupabaseServerConfigured()) {
    const admin = requireCloudAdmin();
    const { data, error } = await admin.from("scans").select("*").eq("id", scanId).single();
    if (error || !data) return null;
    return recoverStaleScanIfNeeded(rowToScan(data as Record<string, unknown>));
  }

  const db = getLocalSqlite();
  const row = db.prepare("SELECT * FROM scans WHERE id = ?").get(scanId) as
    | Record<string, unknown>
    | undefined;
  if (!row) return null;
  return recoverStaleScanIfNeeded(rowToScan(row));
}

export async function listUserScans(userId: string, limit = 20): Promise<ScanRecord[]> {
  if (isSupabaseServerConfigured()) {
    const supabase = await createSupabaseServerClient();
    if (!supabase) return [];
    const { data } = await supabase
      .from("scans")
      .select("*")
      .eq("user_id", userId)
      .order("created_at", { ascending: false })
      .limit(limit);
    const parsed = (data || []).map((r) => rowToScan(r as Record<string, unknown>));
    return Promise.all(parsed.map(recoverStaleScanIfNeeded));
  }
  const db = getLocalSqlite();
  const rows = db
    .prepare("SELECT * FROM scans WHERE user_id = ? ORDER BY created_at DESC LIMIT ?")
    .all(userId, limit) as Record<string, unknown>[];
  const parsed = rows.map(rowToScan);
  return Promise.all(parsed.map(recoverStaleScanIfNeeded));
}

export type AlertDecision =
  | "send_regression"
  | "send_recovery"
  | "suppress_duplicate"
  | "none";

/**
 * Updates scan status & store health WITHOUT suppressing alerts prior to confirmed delivery.
 * - Failed scans update `last_attempt_at` & `consecutive_failures` WITHOUT advancing
 *   `last_scanned_at`, allowing automatic independent retries.
 * - Callers MUST invoke `commitStoreAlertDelivery()` ONLY AFTER `sendTransactionalEmail()`
 *   returns `{ sent: true }`, guaranteeing failed emails never suppress incidents for 24h.
 */
export async function updateScanRecord(
  scanId: string,
  patch: {
    status: ScanRecord["status"];
    bugCount?: number;
    summary?: ScanSummary | null;
    bugs?: TelemetryBug[];
    proofPngUrl?: string | null;
    errorMessage?: string | null;
    storeId?: string | null;
    domain?: string | null;
  }
): Promise<{
  applied: boolean;
  completedAt: string | null;
  alertEmail: string | null;
  alertsEnabled: boolean;
  alertDecision: AlertDecision;
  pendingFingerprint: string | null;
}> {
  const completedAt =
    patch.status === "completed" || patch.status === "failed"
      ? new Date().toISOString()
      : null;

  let resolvedHealth: MonitoredStore["last_status"] | null = null;
  let resolvedCriticalCount = patch.bugCount ?? 0;
  const currentFingerprint =
    patch.status === "completed"
      ? computeCriticalFingerprint(patch.bugs ?? [])
      : "";

  if (patch.status === "completed") {
    const coverage = evaluateScanCoverage({
      domain: patch.domain || "",
      status: "completed",
      summary: patch.summary ?? null,
      bugs: patch.bugs ?? [],
      bug_count: patch.bugCount ?? 0,
    });
    resolvedHealth = coverage.storeHealthStatus;
    resolvedCriticalCount = coverage.criticalCount;
  } else if (patch.status === "failed") {
    resolvedHealth = "warn";
  }

  const evaluateStoreTransition = (storeRow: Record<string, unknown> | undefined) => {
    const alertEmail = storeRow?.alert_email ? String(storeRow.alert_email) : null;
    const alertsEnabled = Boolean(storeRow?.alerts_enabled);
    const prevFp = storeRow?.last_alerted_fingerprint
      ? String(storeRow.last_alerted_fingerprint)
      : "";
    const prevAlertedMs = storeRow?.last_alerted_at
      ? Date.parse(String(storeRow.last_alerted_at))
      : 0;
    const hoursSinceAlert =
      prevAlertedMs && Number.isFinite(prevAlertedMs)
        ? (Date.now() - prevAlertedMs) / (60 * 60 * 1000)
        : 999;

    let alertDecision: AlertDecision = "none";
    let pendingFingerprint: string | null = null;

    if (patch.status === "completed") {
      if (currentFingerprint) {
        if (currentFingerprint !== prevFp || hoursSinceAlert >= 24) {
          alertDecision = alertsEnabled && alertEmail ? "send_regression" : "none";
          pendingFingerprint = currentFingerprint;
        } else {
          alertDecision = "suppress_duplicate";
          pendingFingerprint = prevFp;
        }
      } else if (resolvedHealth === "pass" && prevFp) {
        // Strict stage-verified recovery gate: reuse the exact same evidence-driven
        // `didRetestVerifyBugStage()` logic used by Fix Receipts so recovery NEVER fires
        // when a prior checkout/cart/consent/collector stage was skipped or unconfirmed!
        const priorTokens = prevFp.split("|").filter(Boolean);
        const retestCandidate = {
          domain: patch.domain || "",
          status: "completed" as const,
          summary: patch.summary ?? null,
          bugs: patch.bugs ?? [],
          bug_count: resolvedCriticalCount,
        };
        const allPriorStagesVerified = priorTokens.every((tok) => {
          const [codeAndPixel, stageHint = ""] = tok.split("@");
          const [rawCode, rawPixel] = codeAndPixel.split(":");
          const code = (rawCode || "").toUpperCase();
          const pixelId = rawPixel && rawPixel !== "global" ? rawPixel : undefined;
          return didRetestVerifyBugStage(retestCandidate, {
            code,
            stage: stageHint,
            url: "",
            detail: "",
            pixelId,
            severity: "critical",
          });
        });

        if (allPriorStagesVerified) {
          alertDecision = alertsEnabled && alertEmail ? "send_recovery" : "none";
          pendingFingerprint = null;
        } else {
          // Keep prior alert fingerprint open until the previously failing stage is actually re-verified
          alertDecision = "none";
          pendingFingerprint = prevFp;
        }
      }
    }

    const curExpGa4 = parseIdList(storeRow?.expected_ga4_ids);
    const curExpMeta = parseIdList(storeRow?.expected_meta_ids);
    const nextExpGa4 =
      curExpGa4.length > 0
        ? serializeIdList(curExpGa4)
        : patch.status === "completed" && (patch.summary?.ga4Ids?.length || 0) > 0
          ? serializeIdList(patch.summary?.ga4Ids)
          : "";
    const nextExpMeta =
      curExpMeta.length > 0
        ? serializeIdList(curExpMeta)
        : patch.status === "completed" && (patch.summary?.metaIds?.length || 0) > 0
          ? serializeIdList(patch.summary?.metaIds)
          : "";

    const curPinned = storeRow?.pinned_product_url
      ? String(storeRow.pinned_product_url)
      : null;
    const nextPinned =
      curPinned ||
      (patch.status === "completed" &&
      patch.summary?.productFound &&
      patch.summary?.atcConfirmed &&
      patch.summary?.productUrl
        ? patch.summary.productUrl
        : null);

    const prevConsecFailures = Number(storeRow?.consecutive_failures ?? 0);
    const nextConsecFailures =
      patch.status === "failed"
        ? prevConsecFailures + 1
        : patch.status === "completed"
          ? 0
          : prevConsecFailures;
    const nextLastScannedAt =
      patch.status === "completed"
        ? completedAt
        : storeRow?.last_scanned_at
          ? String(storeRow.last_scanned_at)
          : null;

    return {
      alertEmail,
      alertsEnabled,
      alertDecision,
      pendingFingerprint,
      nextExpGa4,
      nextExpMeta,
      nextPinned,
      nextConsecFailures,
      nextLastScannedAt,
    };
  };

  if (isSupabaseServerConfigured()) {
    const admin = requireCloudAdmin();
    // ALWAYS read existing privacy & metadata before updating — even on `failed` or `running`
    // transitions where `patch.summary` is omitted — so privacy & `summary_json` are NEVER cleared!
    let prevRow: Record<string, unknown> | null = null;
    const prevQuery = await admin
      .from("scans")
      .select("store_id, user_id, is_private, summary_json")
      .eq("id", scanId)
      .single();
    if (prevQuery.error && /is_private/i.test(prevQuery.error.message)) {
      const fallbackPrev = await admin
        .from("scans")
        .select("store_id, user_id, summary_json")
        .eq("id", scanId)
        .single();
      prevRow = (fallbackPrev.data as Record<string, unknown>) || null;
    } else {
      prevRow = (prevQuery.data as Record<string, unknown>) || null;
    }

    const prevSummary =
      prevRow?.summary_json && typeof prevRow.summary_json === "object"
        ? (prevRow.summary_json as Partial<ScanSummary>)
        : null;
    const stickyPrivate = Boolean(
      prevRow?.is_private ||
        prevSummary?.isPrivate ||
        patch.summary?.isPrivate ||
        patch.storeId ||
        prevRow?.store_id ||
        (prevRow?.user_id && (patch.summary?.isPreviewUrl || prevSummary?.isPreviewUrl))
    );

    let finalSummary: Partial<ScanSummary> | null = null;
    if (patch.summary) {
      finalSummary = {
        ...patch.summary,
        ...(stickyPrivate ? { isPrivate: true } : {}),
        ...(prevSummary?.triggeredByUserId && !patch.summary.triggeredByUserId
          ? { triggeredByUserId: prevSummary.triggeredByUserId }
          : {}),
        ...(prevSummary?.targetUrl && !patch.summary.targetUrl
          ? { targetUrl: prevSummary.targetUrl }
          : {}),
        ...(prevSummary?.isPreviewUrl && !patch.summary.isPreviewUrl
          ? { isPreviewUrl: true }
          : {}),
        proofStatus: patch.proofPngUrl ? "attached" : patch.summary.proofStatus || "pending",
      };
    } else if (prevSummary || stickyPrivate) {
      // NEVER wipe existing summary_json to null on `failed` / `running` updates!
      finalSummary = {
        ...(prevSummary || {}),
        ...(stickyPrivate ? { isPrivate: true } : {}),
      };
    }

    // Atomic idempotency guard: once a scan is `completed`, NEVER overwrite it with a late `failed`
    // callback or a duplicate `completed` delivery (preserving summary, findings, proof_png_url & completed_at)!
    const updatePayload: Record<string, unknown> = {
      status: patch.status,
      bug_count: resolvedCriticalCount,
      bugs_json: patch.bugs ?? [],
      error_message: patch.errorMessage ?? null,
      completed_at: completedAt,
    };
    if (finalSummary !== null) {
      updatePayload.summary_json = finalSummary;
    }
    if (stickyPrivate) {
      updatePayload.is_private = true;
    }
    if (patch.proofPngUrl) {
      updatePayload.proof_png_url = patch.proofPngUrl;
    }
    let { data: updatedRows, error: scanErr } = await admin
      .from("scans")
      .update(updatePayload)
      .eq("id", scanId)
      .neq("status", "completed")
      .select("id");
    if (scanErr && /is_private/i.test(scanErr.message)) {
      const payloadNoCol = { ...updatePayload };
      delete payloadNoCol.is_private;
      const retry = await admin
        .from("scans")
        .update(payloadNoCol)
        .eq("id", scanId)
        .neq("status", "completed")
        .select("id");
      updatedRows = retry.data;
      scanErr = retry.error;
    }
    if (scanErr) throw new Error(`Cloud scan update failed: ${scanErr.message}`);
    if (!updatedRows || updatedRows.length === 0) {
      return {
        applied: false,
        completedAt: null,
        alertEmail: null,
        alertsEnabled: false,
        alertDecision: "none",
        pendingFingerprint: null,
      };
    }

    if (patch.storeId) {
      const { data: st } = await admin
        .from("stores")
        .select("*")
        .eq("id", patch.storeId)
        .single();
      const meta = evaluateStoreTransition(
        (st as Record<string, unknown>) || undefined
      );

      if (resolvedHealth) {
        const { error: stErr } = await admin
          .from("stores")
          .update({
            last_status: resolvedHealth,
            last_bug_count: resolvedCriticalCount,
            last_scan_id: scanId,
            last_scanned_at: meta.nextLastScannedAt,
            last_attempt_at: completedAt,
            consecutive_failures: meta.nextConsecFailures,
            expected_ga4_ids: meta.nextExpGa4,
            expected_meta_ids: meta.nextExpMeta,
            pinned_product_url: meta.nextPinned,
          })
          .eq("id", patch.storeId);
        if (stErr) throw new Error(`Cloud store update failed: ${stErr.message}`);
      }
      return {
        applied: true,
        completedAt,
        alertEmail: meta.alertEmail,
        alertsEnabled: meta.alertsEnabled,
        alertDecision: meta.alertDecision,
        pendingFingerprint: meta.pendingFingerprint,
      };
    }
    return {
      applied: true,
      completedAt,
      alertEmail: null,
      alertsEnabled: false,
      alertDecision: "none",
      pendingFingerprint: null,
    };
  }

  const db = getLocalSqlite();
  // Preserve sticky privacy monotonically on SQLite too!
  const prevLocal = db
    .prepare("SELECT store_id, user_id, is_private, summary_json FROM scans WHERE id = ?")
    .get(scanId) as
    | { store_id?: string | null; user_id?: string | null; is_private?: number; summary_json?: string | null }
    | undefined;
  let prevLocalSummary: Partial<ScanSummary> | null = null;
  if (prevLocal?.summary_json) {
    try {
      prevLocalSummary = JSON.parse(prevLocal.summary_json);
    } catch {}
  }
  const stickyLocalPrivate = Boolean(
    prevLocal?.is_private ||
      prevLocalSummary?.isPrivate ||
      patch.summary?.isPrivate ||
      patch.storeId ||
      prevLocal?.store_id ||
      (prevLocal?.user_id && (patch.summary?.isPreviewUrl || prevLocalSummary?.isPreviewUrl))
  );
  const finalLocalSummary = patch.summary
    ? {
        ...patch.summary,
        ...(stickyLocalPrivate ? { isPrivate: true } : {}),
        ...(prevLocalSummary?.triggeredByUserId && !patch.summary.triggeredByUserId
          ? { triggeredByUserId: prevLocalSummary.triggeredByUserId }
          : {}),
        proofStatus: patch.proofPngUrl ? "attached" : patch.summary.proofStatus || "pending",
      }
    : stickyLocalPrivate
      ? { ...(prevLocalSummary || {}), isPrivate: true }
      : null;

  // Atomic SQLite guard: never overwrite an already-completed scan or erase an existing proof_png_url!
  const updateRes = db
    .prepare(
      `UPDATE scans
       SET status = ?,
           bug_count = ?,
           is_private = CASE WHEN is_private = 1 OR ? = 1 THEN 1 ELSE 0 END,
           summary_json = COALESCE(?, summary_json),
           bugs_json = ?,
           proof_png_url = COALESCE(?, proof_png_url),
           error_message = ?,
           completed_at = ?
       WHERE id = ? AND status != 'completed'`
    )
    .run(
      patch.status,
      resolvedCriticalCount,
      stickyLocalPrivate ? 1 : 0,
      finalLocalSummary ? JSON.stringify(finalLocalSummary) : null,
      JSON.stringify(patch.bugs ?? []),
      patch.proofPngUrl ?? null,
      patch.errorMessage ?? null,
      completedAt,
      scanId
    );

  if (!updateRes.changes) {
    return {
      applied: false,
      completedAt: null,
      alertEmail: null,
      alertsEnabled: false,
      alertDecision: "none",
      pendingFingerprint: null,
    };
  }

  if (patch.storeId) {
    const st = db
      .prepare("SELECT * FROM stores WHERE id = ?")
      .get(patch.storeId) as Record<string, unknown> | undefined;
    const meta = evaluateStoreTransition(st);

    if (resolvedHealth) {
      db.prepare(
        `UPDATE stores
         SET last_status = ?, last_bug_count = ?, last_scan_id = ?, last_scanned_at = ?,
             last_attempt_at = ?, consecutive_failures = ?,
             expected_ga4_ids = ?, expected_meta_ids = ?, pinned_product_url = ?
         WHERE id = ?`
      ).run(
        resolvedHealth,
        resolvedCriticalCount,
        scanId,
        meta.nextLastScannedAt,
        completedAt,
        meta.nextConsecFailures,
        meta.nextExpGa4,
        meta.nextExpMeta,
        meta.nextPinned,
        patch.storeId
      );
    }

    return {
      applied: true,
      completedAt,
      alertEmail: meta.alertEmail,
      alertsEnabled: meta.alertsEnabled,
      alertDecision: meta.alertDecision,
      pendingFingerprint: meta.pendingFingerprint,
    };
  }
  return {
    applied: true,
    completedAt,
    alertEmail: null,
    alertsEnabled: false,
    alertDecision: "none",
    pendingFingerprint: null,
  };
}

/**
 * Dedicated Phase-2 Proof PNG updater: atomically writes ONLY `proof_png_url` ONCE on a
 * completed scan record, preserving an already-attached proof on duplicate callbacks and
 * leaving `status`, `bug_count`, `summary_json`, `bugs_json`, `error_message`, and
 * `completed_at` completely untouched.
 */
export async function attachScanProofPng(
  scanId: string,
  proofPngUrl: string
): Promise<{ attached: boolean }> {
  if (isSupabaseServerConfigured()) {
    const admin = requireCloudAdmin();
    const { data, error } = await admin
      .from("scans")
      .update({ proof_png_url: proofPngUrl })
      .eq("id", scanId)
      .eq("status", "completed")
      .is("proof_png_url", null)
      .select("id");
    if (error) {
      throw new Error(`Cloud proof PNG attach failed: ${error.message}`);
    }
    const attached = Boolean(data && data.length > 0);
    if (attached) {
      await recordScanProofStatus(scanId, { status: "attached", error: null }).catch(() => {});
    }
    return { attached };
  }

  const db = getLocalSqlite();
  const res = db
    .prepare(
      `UPDATE scans
       SET proof_png_url = ?
       WHERE id = ? AND status = 'completed' AND (proof_png_url IS NULL OR proof_png_url = '')`
    )
    .run(proofPngUrl, scanId);
  const attached = Number(res.changes || 0) > 0;
  if (attached) {
    await recordScanProofStatus(scanId, { status: "attached", error: null }).catch(() => {});
  }
  return { attached };
}

/**
 * Persists Phase-2 Proof PNG status (`attached` or `failed` + `proofError`) independently
 * inside `summary_json` WITHOUT ever touching `status`, `bug_count`, `bugs_json`,
 * `proof_png_url`, or `completed_at`.
 */
export async function recordScanProofStatus(
  scanId: string,
  params: { status: "attached" | "failed"; error?: string | null }
): Promise<void> {
  const existing = await getScanRecord(scanId);
  if (!existing || !existing.summary) return;
  // Never downgrade an already-attached proof back to `failed` on a late error!
  if (params.status === "failed" && existing.proof_png_url) return;

  const updatedSummary: ScanSummary = {
    ...existing.summary,
    proofStatus: params.status,
    proofError: params.status === "failed" ? (params.error || "Proof PNG upload failed").slice(0, 240) : null,
  };

  if (isSupabaseServerConfigured()) {
    const admin = requireCloudAdmin();
    await admin
      .from("scans")
      .update({ summary_json: updatedSummary })
      .eq("id", scanId)
      .eq("status", "completed");
    return;
  }

  const db = getLocalSqlite();
  db.prepare(
    "UPDATE scans SET summary_json = ? WHERE id = ? AND status = 'completed'"
  ).run(JSON.stringify(updatedSummary), scanId);
}

/**
 * Two-phase alert commit: persists `last_alerted_fingerprint` & `last_alerted_at`
 * ONLY AFTER the email provider actually accepts delivery (`mailRes.sent === true`).
 */
export async function commitStoreAlertDelivery(
  storeId: string,
  params: { fingerprint: string | null; sentAt?: string }
): Promise<void> {
  const sentAt = params.sentAt || new Date().toISOString();
  if (isSupabaseServerConfigured()) {
    const admin = requireCloudAdmin();
    const { error } = await admin
      .from("stores")
      .update({
        last_alerted_fingerprint: params.fingerprint,
        last_alerted_at: sentAt,
      })
      .eq("id", storeId);
    if (error) throw new Error(`Cloud alert delivery commit failed: ${error.message}`);
    return;
  }

  const db = getLocalSqlite();
  db.prepare(
    "UPDATE stores SET last_alerted_fingerprint = ?, last_alerted_at = ? WHERE id = ?"
  ).run(params.fingerprint, sentAt, storeId);
}

const PRIVATE_PROOFS_BUCKET = "pixelwarden-private-proofs";
const PUBLIC_PROOFS_BUCKET = "pixelwarden-proofs";

/**
 * Validates and persists a Proof Card PNG received from the remote scanner webhook.
 * - Private monitored & draft preview scans are stored in a PRIVATE Supabase Storage bucket
 *   (`pixelwarden-private-proofs`, `public: false`) referenced by an opaque `private:<bucket>/<path>`
 *   locator that is NEVER directly accessible without passing `/api/proofs/<id>` auth checks.
 * - Public anonymous scans use `pixelwarden-proofs` in cloud mode or `.data/proofs/` locally.
 */
export async function persistProofPngFromBase64(
  scanId: string,
  rawBase64: string,
  opts?: { isPrivate?: boolean }
): Promise<string | null> {
  if (!/^[a-zA-Z0-9_-]{4,48}$/.test(scanId)) {
    return null;
  }
  const cleanB64 = rawBase64
    .trim()
    .replace(/^data:image\/png;base64,/i, "")
    .replace(/\s+/g, "");
  if (!cleanB64) return null;

  const buf = Buffer.from(cleanB64, "base64");
  const isPngHeader =
    buf.length >= 32 &&
    buf.length <= 2_500_000 &&
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47 &&
    buf[4] === 0x0d &&
    buf[5] === 0x0a &&
    buf[6] === 0x1a &&
    buf[7] === 0x0a;

  if (!isPngHeader) {
    return null;
  }

  if (isSupabaseServerConfigured()) {
    const admin = requireCloudAdmin();
    const storagePath = `${scanId}.png`;
    if (opts?.isPrivate) {
      let { error } = await admin.storage
        .from(PRIVATE_PROOFS_BUCKET)
        .upload(storagePath, buf, {
          contentType: "image/png",
          upsert: false,
        });
      if (error && /bucket not found/i.test(error.message)) {
        await admin.storage
          .createBucket(PRIVATE_PROOFS_BUCKET, { public: false })
          .catch(() => {});
        const retry = await admin.storage
          .from(PRIVATE_PROOFS_BUCKET)
          .upload(storagePath, buf, {
            contentType: "image/png",
            upsert: false,
          });
        error = retry.error;
      }
      // If object already exists on duplicate upload, preserve the existing accepted proof!
      if (error && !/already exists|duplicate/i.test(error.message)) {
        throw new Error(`Cloud private Proof PNG upload failed: ${error.message}`);
      }
      return `private:${PRIVATE_PROOFS_BUCKET}/${storagePath}`;
    }

    const { error } = await admin.storage
      .from(PUBLIC_PROOFS_BUCKET)
      .upload(storagePath, buf, {
        contentType: "image/png",
        upsert: false,
      });
    if (error && !/already exists|duplicate/i.test(error.message)) {
      throw new Error(`Cloud Proof PNG upload failed: ${error.message}`);
    }
    const { data } = admin.storage
      .from(PUBLIC_PROOFS_BUCKET)
      .getPublicUrl(storagePath);
    return data?.publicUrl || null;
  }

  try {
    fs.mkdirSync(LOCAL_PROOFS_DIR, { recursive: true });
    const dest = path.join(LOCAL_PROOFS_DIR, `${scanId}.png`);
    // Write-once: never overwrite an already-persisted local proof PNG on duplicate callbacks
    if (!fs.existsSync(dest)) {
      fs.writeFileSync(dest, buf);
    }
    return `/api/proofs/${scanId}`;
  } catch {
    return null;
  }
}

/**
 * Downloads a private Proof Card PNG stored under `private:<bucket>/<objectPath>` via the
 * Supabase service role client. Call ONLY after verifying `canAccessScanReport()`.
 */
export async function downloadPrivateProofPng(
  locator: string
): Promise<Buffer | null> {
  if (!locator.startsWith("private:") || !isSupabaseServerConfigured()) {
    return null;
  }
  const rest = locator.slice("private:".length);
  const slashIdx = rest.indexOf("/");
  if (slashIdx <= 0) return null;
  const bucket = rest.slice(0, slashIdx);
  const objectPath = rest.slice(slashIdx + 1);
  if (!bucket || !objectPath) return null;

  const admin = requireCloudAdmin();
  const { data, error } = await admin.storage.from(bucket).download(objectPath);
  if (error || !data) return null;
  return Buffer.from(await data.arrayBuffer());
}

export interface LegacyProofMigrationAdapter {
  downloadPublic: (objectPath: string) => Promise<Buffer | null>;
  uploadPrivate: (objectPath: string, buf: Buffer) => Promise<{ ok: boolean; error?: string }>;
  removePublic: (objectPath: string) => Promise<{ ok: boolean; error?: string }>;
  updateScanProofState: (
    scanId: string,
    patch: { proofPngUrl?: string; pendingPublicProofCleanup: string | null }
  ) => Promise<{ ok: boolean; error?: string }>;
}

/**
 * Durable, retryable legacy proof migration state machine:
 *   1. If `scan.proof_png_url` still points to the public bucket, copies the PNG into the private
 *      bucket AND writes `proof_png_url = private:...` together with a durable cleanup tombstone
 *      (`summary.pendingPublicProofCleanup = objectPath`) BEFORE deleting the public object.
 *   2. Attempts confirmed deletion of the public object (`removePublic`).
 *   3. Clears `pendingPublicProofCleanup = null` ONLY AFTER public deletion succeeds without error.
 *   4. On any subsequent read or inventory sweep where `pendingPublicProofCleanup` is still set,
 *      retries `removePublic` until confirmed deleted!
 */
export async function migrateLegacyPrivateProofWithAdapter(
  scan: ScanRecord,
  adapter: LegacyProofMigrationAdapter
): Promise<{
  migrated: boolean;
  publicDeleted: boolean;
  pendingCleanup: string | null;
  locator: string | null;
}> {
  if (!isScanPrivateReport(scan)) {
    return {
      migrated: false,
      publicDeleted: false,
      pendingCleanup: null,
      locator: scan.proof_png_url,
    };
  }

  const url = scan.proof_png_url?.trim() || "";
  const existingPending = scan.summary?.pendingPublicProofCleanup?.trim() || null;

  // Case A: Already switched to private locator, but prior public deletion failed -> retry cleanup!
  if (url.startsWith("private:") && existingPending) {
    const del = await adapter.removePublic(existingPending);
    if (del.ok) {
      await adapter.updateScanProofState(scan.id, { pendingPublicProofCleanup: null });
      return {
        migrated: false,
        publicDeleted: true,
        pendingCleanup: null,
        locator: url,
      };
    }
    return {
      migrated: false,
      publicDeleted: false,
      pendingCleanup: existingPending,
      locator: url,
    };
  }

  if (!url || url.startsWith("private:")) {
    return {
      migrated: false,
      publicDeleted: true,
      pendingCleanup: null,
      locator: url || null,
    };
  }

  const match = url.match(
    new RegExp(`/storage/v1/object/public/${PUBLIC_PROOFS_BUCKET}/([^?#]+)`, "i")
  );
  if (!match) {
    return {
      migrated: false,
      publicDeleted: false,
      pendingCleanup: existingPending,
      locator: url,
    };
  }

  const objectPath = decodeURIComponent(match[1]);
  const buf = await adapter.downloadPublic(objectPath);
  if (!buf) {
    return {
      migrated: false,
      publicDeleted: false,
      pendingCleanup: existingPending,
      locator: url,
    };
  }

  const up = await adapter.uploadPrivate(objectPath, buf);
  if (!up.ok) {
    return {
      migrated: false,
      publicDeleted: false,
      pendingCleanup: existingPending,
      locator: url,
    };
  }

  const privateLocator = `private:${PRIVATE_PROOFS_BUCKET}/${objectPath}`;
  // Write private locator + durable cleanup tombstone BEFORE deleting public copy!
  const dbSwitch = await adapter.updateScanProofState(scan.id, {
    proofPngUrl: privateLocator,
    pendingPublicProofCleanup: objectPath,
  });
  if (!dbSwitch.ok) {
    return {
      migrated: false,
      publicDeleted: false,
      pendingCleanup: existingPending,
      locator: url,
    };
  }

  const del = await adapter.removePublic(objectPath);
  if (del.ok) {
    await adapter.updateScanProofState(scan.id, {
      pendingPublicProofCleanup: null,
    });
    return {
      migrated: true,
      publicDeleted: true,
      pendingCleanup: null,
      locator: privateLocator,
    };
  }

  // Deletion failed (e.g. storage outage) -> tombstone stays set so next authorized read / sweep retries!
  return {
    migrated: true,
    publicDeleted: false,
    pendingCleanup: objectPath,
    locator: privateLocator,
  };
}

/**
 * Migrates a legacy private scan's Proof PNG out of the public `pixelwarden-proofs` bucket
 * into the private `pixelwarden-private-proofs` bucket, tracks public deletion until confirmed,
 * and retries any previously failed cleanup tombstones.
 */
export async function migrateLegacyPrivateProofPng(
  scan: ScanRecord
): Promise<{
  migrated: boolean;
  publicDeleted: boolean;
  pendingCleanup: string | null;
  locator: string | null;
}> {
  if (!isSupabaseServerConfigured() || !isScanPrivateReport(scan)) {
    return {
      migrated: false,
      publicDeleted: false,
      pendingCleanup: scan.summary?.pendingPublicProofCleanup || null,
      locator: scan.proof_png_url,
    };
  }

  const admin = requireCloudAdmin();
  return migrateLegacyPrivateProofWithAdapter(scan, {
    downloadPublic: async (objectPath) => {
      const { data: blob, error } = await admin.storage
        .from(PUBLIC_PROOFS_BUCKET)
        .download(objectPath);
      if (error || !blob) return null;
      return Buffer.from(await blob.arrayBuffer());
    },
    uploadPrivate: async (objectPath, buf) => {
      let { error } = await admin.storage
        .from(PRIVATE_PROOFS_BUCKET)
        .upload(objectPath, buf, { contentType: "image/png", upsert: false });
      if (error && /bucket not found/i.test(error.message)) {
        await admin.storage
          .createBucket(PRIVATE_PROOFS_BUCKET, { public: false })
          .catch(() => {});
        const retry = await admin.storage
          .from(PRIVATE_PROOFS_BUCKET)
          .upload(objectPath, buf, { contentType: "image/png", upsert: false });
        error = retry.error;
      }
      if (error && !/already exists|duplicate/i.test(error.message)) {
        return { ok: false, error: error.message };
      }
      return { ok: true };
    },
    removePublic: async (objectPath) => {
      const { error } = await admin.storage
        .from(PUBLIC_PROOFS_BUCKET)
        .remove([objectPath]);
      if (error && !/not found|no such/i.test(error.message)) {
        return { ok: false, error: error.message };
      }
      return { ok: true };
    },
    updateScanProofState: async (scanId, patch) => {
      const current = await getScanRecord(scanId);
      const nextSummary = {
        ...(current?.summary || ({} as Partial<ScanSummary>)),
        isPrivate: true,
        pendingPublicProofCleanup: patch.pendingPublicProofCleanup,
      };
      const updateObj: Record<string, unknown> = { summary_json: nextSummary };
      if (patch.proofPngUrl) updateObj.proof_png_url = patch.proofPngUrl;
      const { error } = await admin.from("scans").update(updateObj).eq("id", scanId);
      if (error) return { ok: false, error: error.message };
      return { ok: true };
    },
  });
}

export interface DueMonitoredStoreJob {
  scanId: string;
  storeId: string;
  domain: string;
  pinnedProductUrl: string | null;
  alertEmail: string | null;
  alertsEnabled: boolean;
  planTier: PlanTier;
}

const PLAN_SWEEP_INTERVAL_MS: Record<Exclude<PlanTier, "free">, number> = {
  scale: 355 * 60 * 1000, // 6h sweeps (4x daily, sustainable unit economics)
  agency: 715 * 60 * 1000, // 12h sweeps (twice daily + fair-use deploy retests)
  starter: 1435 * 60 * 1000, // 24h sweeps (daily)
};
const FAILURE_RETRY_DELAY_MS = 55 * 60 * 1000; // Independent 1h retry for transient failures (max 3 retries)

/**
 * Atomically claims all active paid monitored stores due for a scheduled sweep
 * (Scale = 6h, Agency = 12h, Starter = 24h) OR eligible for an independent failure retry,
 * respects full 25-minute batch leases, and returns the claimed jobs.
 */
export async function listDueMonitoredStoresAndCreateScans(
  maxBatch = 40
): Promise<DueMonitoredStoreJob[]> {
  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const leaseExpiresAt = new Date(nowMs + SCHEDULED_LEASE_MS).toISOString();

  type CandidateStore = {
    id: string;
    user_id: string;
    domain: string;
    pinned_product_url: string | null;
    alert_email: string | null;
    alerts_enabled: boolean;
    last_scanned_at: string | null;
    last_attempt_at: string | null;
    consecutive_failures: number;
    plan_tier: PlanTier;
  };

  const isStoreDue = (st: CandidateStore): boolean => {
    if (st.plan_tier === "free") return false;
    // Independent failure retry: retry failed stores after ~1h (up to 3 consecutive retries)
    if (st.consecutive_failures > 0 && st.consecutive_failures < 3) {
      const attemptMs = st.last_attempt_at ? Date.parse(st.last_attempt_at) : 0;
      if (!attemptMs || !Number.isFinite(attemptMs) || nowMs - attemptMs >= FAILURE_RETRY_DELAY_MS) {
        return true;
      }
    }
    const intervalMs = PLAN_SWEEP_INTERVAL_MS[st.plan_tier];
    const lastMs = st.last_scanned_at ? Date.parse(st.last_scanned_at) : 0;
    return !st.last_scanned_at || !Number.isFinite(lastMs) || nowMs - lastMs >= intervalMs;
  };

  if (isSupabaseServerConfigured()) {
    const admin = requireCloudAdmin();
    const [profilesRes, storesRes, activeScansRes] =
      await Promise.all([
        admin
          .from("profiles")
          .select("id, plan_tier, plan_status")
          .eq("plan_status", "active")
          .in("plan_tier", ["starter", "agency", "scale", "store"]),
        admin
          .from("stores")
          .select(
            "id, user_id, domain, pinned_product_url, alert_email, alerts_enabled, last_scanned_at, last_attempt_at, consecutive_failures"
          ),
        admin
          .from("scans")
          .select("store_id, created_at, execution_mode, lease_expires_at")
          .in("status", ["queued", "running"])
          .not("store_id", "is", null),
      ]);

    const firstError = profilesRes.error || storesRes.error || activeScansRes.error;
    if (firstError) {
      const detail = [firstError.code, firstError.message, firstError.details, firstError.hint]
        .filter(Boolean)
        .join(" | ");
      throw new Error(`Cloud cron query failed: ${detail || "unknown Supabase error"}`);
    }
    const profiles = profilesRes.data;
    const stores = storesRes.data;
    const activeScans = activeScansRes.data;

    const tierByUser = new Map<string, PlanTier>();
    for (const p of profiles || []) {
      const t = normalizePlanTier(p.plan_tier);
      if (t !== "free") tierByUser.set(String(p.id), t);
    }

    const inFlightStoreIds = new Set<string>();
    for (const sc of activeScans || []) {
      const leaseMs = sc.lease_expires_at
        ? Date.parse(String(sc.lease_expires_at))
        : Date.parse(String(sc.created_at)) +
          (sc.execution_mode === "scheduled" ? SCHEDULED_LEASE_MS : ON_DEMAND_LEASE_MS);
      if (sc.store_id && Number.isFinite(leaseMs) && leaseMs > nowMs) {
        inFlightStoreIds.add(String(sc.store_id));
      }
    }

    const candidates: CandidateStore[] = [];
    for (const st of stores || []) {
      const tier = tierByUser.get(String(st.user_id));
      if (!tier) continue;
      candidates.push({
        id: String(st.id),
        user_id: String(st.user_id),
        domain: String(st.domain),
        pinned_product_url: st.pinned_product_url ? String(st.pinned_product_url) : null,
        alert_email: st.alert_email ? String(st.alert_email) : null,
        alerts_enabled: Boolean(st.alerts_enabled),
        last_scanned_at: st.last_scanned_at ? String(st.last_scanned_at) : null,
        last_attempt_at: st.last_attempt_at ? String(st.last_attempt_at) : null,
        consecutive_failures: Number(st.consecutive_failures ?? 0),
        plan_tier: tier,
      });
    }

    candidates.sort((a, b) => {
      const ta = a.last_scanned_at ? Date.parse(a.last_scanned_at) : 0;
      const tb = b.last_scanned_at ? Date.parse(b.last_scanned_at) : 0;
      return ta - tb;
    });

    const dueJobs: DueMonitoredStoreJob[] = [];
    for (const st of candidates) {
      if (dueJobs.length >= maxBatch) break;
      if (inFlightStoreIds.has(st.id) || !isStoreDue(st)) continue;

      // Guard against a fresh in-flight lease claimed moments ago via `last_attempt_at`
      if (st.last_attempt_at) {
        const attemptMs = Date.parse(st.last_attempt_at);
        const scannedMs = st.last_scanned_at ? Date.parse(st.last_scanned_at) : 0;
        if (
          Number.isFinite(attemptMs) &&
          nowMs - attemptMs < SCHEDULED_LEASE_MS &&
          (!Number.isFinite(scannedMs) || attemptMs > scannedMs)
        ) {
          continue;
        }
      }

      // Atomic per-store Compare-And-Swap claim on `stores.last_attempt_at` inside Postgres:
      // Guarantees two overlapping cloud cron workers NEVER claim the same store!
      let claimQuery = admin
        .from("stores")
        .update({ last_attempt_at: nowIso })
        .eq("id", st.id);
      if (st.last_attempt_at) {
        claimQuery = claimQuery.eq("last_attempt_at", st.last_attempt_at);
      } else {
        claimQuery = claimQuery.is("last_attempt_at", null);
      }
      const { data: claimedRows, error: claimErr } = await claimQuery.select("id");
      if (claimErr || !claimedRows || claimedRows.length === 0) {
        continue;
      }

      try {
        const scan = await createScanRecord({
          domain: st.domain,
          userId: st.user_id,
          storeId: st.id,
          executionMode: "scheduled",
          initialStatus: "running",
        });
        dueJobs.push({
          scanId: scan.id,
          storeId: st.id,
          domain: st.domain,
          pinnedProductUrl: st.pinned_product_url,
          alertEmail: st.alerts_enabled ? st.alert_email : null,
          alertsEnabled: st.alerts_enabled,
          planTier: st.plan_tier,
        });
      } catch (createErr) {
        // Release lease safely if scan insert failed so the next retry can pick it up
        await admin
          .from("stores")
          .update({ last_attempt_at: st.last_attempt_at })
          .eq("id", st.id)
          .eq("last_attempt_at", nowIso);
        throw createErr;
      }
    }
    return dueJobs;
  }

  // Local SQLite atomic transactional claim (prevents duplicate claims on simultaneous cron calls)
  const db = getLocalSqlite();
  db.exec("BEGIN IMMEDIATE");
  try {
    const rows = db
      .prepare(
        `SELECT s.id, s.user_id, s.domain, s.pinned_product_url, s.alert_email, s.alerts_enabled,
                s.last_scanned_at, s.last_attempt_at, s.consecutive_failures, p.plan_tier
         FROM stores s
         INNER JOIN profiles p ON p.id = s.user_id
         WHERE p.plan_status = 'active' AND p.plan_tier IN ('starter', 'agency', 'scale', 'store')`
      )
      .all() as Array<Record<string, unknown>>;

    const activeRows = db
      .prepare(
        `SELECT DISTINCT store_id FROM scans
         WHERE store_id IS NOT NULL
           AND status IN ('queued', 'running')
           AND (lease_expires_at IS NULL OR lease_expires_at > ?)`
      )
      .all(nowIso) as Array<{ store_id?: string }>;

    const inFlightStoreIds = new Set<string>();
    for (const r of activeRows) {
      if (r.store_id) inFlightStoreIds.add(String(r.store_id));
    }

    const candidates: CandidateStore[] = [];
    for (const r of rows) {
      const tier = normalizePlanTier(r.plan_tier);
      if (tier === "free") continue;
      candidates.push({
        id: String(r.id),
        user_id: String(r.user_id),
        domain: String(r.domain),
        pinned_product_url: r.pinned_product_url ? String(r.pinned_product_url) : null,
        alert_email: r.alert_email ? String(r.alert_email) : null,
        alerts_enabled: Boolean(r.alerts_enabled),
        last_scanned_at: r.last_scanned_at ? String(r.last_scanned_at) : null,
        last_attempt_at: r.last_attempt_at ? String(r.last_attempt_at) : null,
        consecutive_failures: Number(r.consecutive_failures ?? 0),
        plan_tier: tier,
      });
    }

    candidates.sort((a, b) => {
      const ta = a.last_scanned_at ? Date.parse(a.last_scanned_at) : 0;
      const tb = b.last_scanned_at ? Date.parse(b.last_scanned_at) : 0;
      return ta - tb;
    });

    const insertScanStmt = db.prepare(
      `INSERT INTO scans (id, store_id, user_id, is_private, execution_mode, lease_expires_at, domain, status, bug_count, summary_json, bugs_json, created_at)
       VALUES (?, ?, ?, 1, 'scheduled', ?, ?, 'running', 0, '{"isPrivate":true}', '[]', ?)`
    );

    const dueJobs: DueMonitoredStoreJob[] = [];
    for (const st of candidates) {
      if (dueJobs.length >= maxBatch) break;
      if (inFlightStoreIds.has(st.id) || !isStoreDue(st)) continue;

      const scanId = generateId("rpt");
      insertScanStmt.run(scanId, st.id, st.user_id, leaseExpiresAt, st.domain, nowIso);
      dueJobs.push({
        scanId,
        storeId: st.id,
        domain: st.domain,
        pinnedProductUrl: st.pinned_product_url,
        alertEmail: st.alerts_enabled ? st.alert_email : null,
        alertsEnabled: st.alerts_enabled,
        planTier: st.plan_tier,
      });
    }
    db.exec("COMMIT");
    return dueJobs;
  } catch (err) {
    try {
      db.exec("ROLLBACK");
    } catch {}
    throw err;
  }
}

export interface StoreIncidentEvent {
  code: string;
  pixelId: string | null;
  firstSeenAt: string;
  lastSeenAt: string;
  resolvedAt: string | null;
  status: "active" | "resolved";
  scanId: string;
}

export interface StoreHealthHistory {
  store: MonitoredStore;
  recentScans: ScanRecord[];
  metrics7d: {
    totalChecks: number;
    verifiedPasses: number;
    fullFunnelPasses: number;
    cartOnlyPasses: number;
    criticalFailures: number;
    partialOrFailed: number;
    cleanRatePct: number;
  };
  incidents: StoreIncidentEvent[];
  weeklySummaryText: string;
}

/**
 * Strict Evidence Gate for Incident Resolution (Single Source of Truth):
 * Delegates directly to `didRetestVerifyBugStage()` so Monitoring Incident History,
 * Fix Receipts, and Recovery Alerts ALL enforce identical stage-, destination-, and
 * terminal HTTP 2xx evidence checks (e.g. an unanswered `attempted` checkout hit NEVER
 * closes an open checkout incident!).
 */
function didScanExerciseIncidentStage(
  scan: ScanRecord,
  incidentCode: string,
  incidentPixelId: string | null,
  incidentStage: string = ""
): boolean {
  if (scan.status !== "completed" || !scan.summary) return false;
  return didRetestVerifyBugStage(scan, {
    code: incidentCode,
    stage: incidentStage,
    url: "",
    detail: "",
    pixelId: incidentPixelId || undefined,
    severity: "critical",
  });
}

/**
 * Returns full 7-day reliability metrics (including failed runs, never truncated at 30 rows),
 * strict stage-verified regression history, and an honest Weekly Client Health Summary.
 */
export async function getStoreHealthHistory(
  userId: string,
  storeId: string
): Promise<StoreHealthHistory | null> {
  const stores = await listUserStores(userId);
  const store = stores.find((s) => s.id === storeId);
  if (!store) return null;

  const sevenDaysAgoMs = Date.now() - 7 * 24 * 60 * 60 * 1000;
  const sevenDaysAgoIso = new Date(sevenDaysAgoMs).toISOString();
  const thirtyDaysAgoIso = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString();

  let rawScans: ScanRecord[] = [];
  if (isSupabaseServerConfigured()) {
    const supabase = await createSupabaseServerClient();
    if (!supabase) return null;
    const { data, error } = await supabase
      .from("scans")
      .select("*")
      .eq("store_id", storeId)
      .gte("created_at", thirtyDaysAgoIso)
      .order("created_at", { ascending: false })
      .limit(500);
    if (error) throw new Error(`Cloud store history fetch failed: ${error.message}`);
    rawScans = (data || []).map((r) => rowToScan(r as Record<string, unknown>));
  } else {
    const db = getLocalSqlite();
    const rows = db
      .prepare(
        "SELECT * FROM scans WHERE store_id = ? AND created_at >= ? ORDER BY created_at DESC LIMIT 500"
      )
      .all(storeId, thirtyDaysAgoIso) as Record<string, unknown>[];
    rawScans = rows.map(rowToScan);
  }

  const allWindowScans = await Promise.all(rawScans.map(recoverStaleScanIfNeeded));
  const recentScans = allWindowScans.slice(0, 30);

  // Full 7-day reliability metrics INCLUDING failed runs (only exclude currently running jobs)
  const scans7d = allWindowScans.filter(
    (s) =>
      (s.status === "completed" || s.status === "failed") &&
      Date.parse(s.created_at) >= sevenDaysAgoMs
  );

  let verifiedPasses = 0;
  let fullFunnelPasses = 0;
  let cartOnlyPasses = 0;
  let criticalFailures = 0;
  let partialOrFailed = 0;

  for (const sc of scans7d) {
    if (sc.status === "failed") {
      partialOrFailed += 1;
      continue;
    }
    const cov = evaluateScanCoverage(sc);
    if (cov.verdict === "pass") {
      verifiedPasses += 1;
      if (cov.siteType === "website" || Boolean(cov.checkoutInitiated)) {
        fullFunnelPasses += 1;
      } else {
        cartOnlyPasses += 1;
      }
    } else if (cov.verdict === "fail") {
      criticalFailures += 1;
    } else {
      partialOrFailed += 1;
    }
  }

  const totalChecks = scans7d.length;
  const cleanRatePct =
    totalChecks > 0 ? Math.round((verifiedPasses / totalChecks) * 100) : 0;

  // Chronological incident timeline (oldest -> newest across 30d window)
  const chrono = [...allWindowScans]
    .filter((s) => s.status === "completed")
    .reverse();

  const incidentMap = new Map<string, StoreIncidentEvent & { _stage?: string }>();
  for (const sc of chrono) {
    const critSet = new Set<string>();
    const critBugs = (sc.bugs || []).filter((b) => b.severity !== "warning");
    const ts = sc.completed_at || sc.created_at;

    for (const b of critBugs) {
      const key = `${b.code}::${b.pixelId || "global"}`;
      critSet.add(key);
      const existing = incidentMap.get(key);
      if (!existing) {
        incidentMap.set(key, {
          code: b.code,
          pixelId: b.pixelId || null,
          firstSeenAt: ts,
          lastSeenAt: ts,
          resolvedAt: null,
          status: "active",
          scanId: sc.id,
          _stage: b.stage || "",
        });
      } else {
        existing.lastSeenAt = ts;
        existing.status = "active";
        existing.resolvedAt = null;
        existing.scanId = sc.id;
        if (b.stage) existing._stage = b.stage;
      }
    }

    // Resolve open incidents ONLY when this completed scan strictly verified the failed stage & pixel with terminal 2xx
    for (const [key, inc] of incidentMap.entries()) {
      if (
        inc.status === "active" &&
        !critSet.has(key) &&
        didScanExerciseIncidentStage(sc, inc.code, inc.pixelId, inc._stage || "")
      ) {
        inc.status = "resolved";
        inc.resolvedAt = ts;
      }
    }
  }

  const incidents: StoreIncidentEvent[] = [...incidentMap.values()]
    .map((inc) => ({
      code: inc.code,
      pixelId: inc.pixelId,
      firstSeenAt: inc.firstSeenAt,
      lastSeenAt: inc.lastSeenAt,
      resolvedAt: inc.resolvedAt,
      status: inc.status,
      scanId: inc.scanId,
    }))
    .sort((a, b) => Date.parse(b.lastSeenAt) - Date.parse(a.lastSeenAt));

  const activeIncidents = incidents.filter((i) => i.status === "active");
  const resolved7d = incidents.filter(
    (i) =>
      i.status === "resolved" &&
      i.resolvedAt &&
      Date.parse(i.resolvedAt) >= sevenDaysAgoMs
  );

  const dateLabel = new Date().toLocaleDateString("en-US", {
    month: "short",
    day: "numeric",
    year: "numeric",
  });

  // Honest Weekly Status Line — separates full-journey (incl. checkout) vs cart-only passes!
  let statusLine: string;
  if (activeIncidents.length > 0) {
    statusLine = `Status: ACTION REQUIRED — Active critical issue(s): ${activeIncidents
      .map((i) => `${i.code}${i.pixelId ? ` (${i.pixelId})` : ""}`)
      .join(", ")}`;
  } else if (totalChecks === 0) {
    statusLine =
      "Status: NO CHECKS RECORDED — No completed browser funnel checks ran in the last 7 days.";
  } else if (verifiedPasses === 0) {
    statusLine = `Status: COVERAGE INCOMPLETE — 0 verified funnel passes completed in the last 7 days (${partialOrFailed} partial or failed run${partialOrFailed === 1 ? "" : "s"}). Pin an in-stock product URL to verify Add-to-Cart tracking.`;
  } else if (partialOrFailed > 0 || criticalFailures > 0) {
    statusLine = `Status: PARTIAL COVERAGE — ${verifiedPasses}/${totalChecks} checks verified clean (${fullFunnelPasses} full-journey, ${cartOnlyPasses} cart-only; ${cleanRatePct}%), with ${partialOrFailed} partial/failed run${partialOrFailed === 1 ? "" : "s"} and ${criticalFailures} earlier critical alert${criticalFailures === 1 ? "" : "s"} resolved.`;
  } else if (fullFunnelPasses === totalChecks) {
    statusLine = `Status: ALL CLEAR — ${fullFunnelPasses}/${totalChecks} automated full-journey checks verified clean across Homepage, CMP, Product, Cart & Checkout.`;
  } else {
    statusLine = `Status: CART FUNNEL CLEAR (CHECKOUT NOT VERIFIED ON ALL RUNS) — ${fullFunnelPasses} full-journey pass${fullFunnelPasses === 1 ? "" : "es"} and ${cartOnlyPasses} cart-only pass${cartOnlyPasses === 1 ? "" : "es"} across ${totalChecks} checks.`;
  }

  const weeklySummaryText = [
    `PixelWarden Weekly Telemetry Health Summary — ${store.label} (${store.domain})`,
    `Report Date: ${dateLabel}`,
    `--------------------------------------------------`,
    `• Automated browser checks (last 7 days): ${totalChecks} (Window since ${sevenDaysAgoIso.slice(0, 10)})`,
    `• Full-journey verified passes (incl. checkout): ${fullFunnelPasses}/${totalChecks}`,
    `• Cart-only verified passes (checkout not tested): ${cartOnlyPasses}/${totalChecks}`,
    `• Partial or failed check runs: ${partialOrFailed}`,
    `• Active critical tracking issues: ${activeIncidents.length}`,
    `• Issues caught & verified resolved this week: ${resolved7d.length}`,
    store.expected_ga4_ids.length > 0
      ? `• Monitored GA4 Baseline: ${store.expected_ga4_ids.join(", ")}`
      : null,
    store.expected_meta_ids.length > 0
      ? `• Monitored Meta Pixel Baseline: ${store.expected_meta_ids.join(", ")}`
      : null,
    "",
    statusLine,
    store.last_scan_id
      ? `Latest Verification Proof: ${(process.env.NEXT_PUBLIC_APP_URL || "https://pixelwarden.onrender.com").replace(/\/+$/, "")}/report/${store.last_scan_id}`
      : null,
  ]
    .filter((line) => line !== null)
    .join("\n");

  return {
    store,
    recentScans,
    metrics7d: {
      totalChecks,
      verifiedPasses,
      fullFunnelPasses,
      cartOnlyPasses,
      criticalFailures,
      partialOrFailed,
      cleanRatePct,
    },
    incidents,
    weeklySummaryText,
  };
}

/* ============================================================================
 * ENTERPRISE BILLING (Server-Owned Checkouts, Idempotency & Lifecycle Sync)
 * ============================================================================ */

export interface BillingCheckoutRecord {
  id: string;
  user_id: string;
  plan_tier: Exclude<PlanTier, "free">;
  expected_currency: string;
  expected_amount_cents: number;
  status: "pending" | "paid" | "canceled" | "expired";
  provider_payment_id: string | null;
  created_at: string;
}

export async function createBillingCheckout(params: {
  userId: string;
  planTier: Exclude<PlanTier, "free">;
}): Promise<BillingCheckoutRecord> {
  const id = generateId("chk");
  const expectedAmountCents = PLAN_LIMITS[params.planTier].priceUsd * 100;
  const now = new Date().toISOString();

  if (isSupabaseServerConfigured()) {
    const admin = requireCloudAdmin();
    const { data, error } = await admin
      .from("billing_checkouts")
      .insert({
        id,
        user_id: params.userId,
        plan_tier: params.planTier,
        expected_currency: "USD",
        expected_amount_cents: expectedAmountCents,
        status: "pending",
      })
      .select("*")
      .single();
    if (error || !data) {
      throw new Error(`Cloud checkout creation failed: ${error?.message || "Unknown"}`);
    }
    return data as BillingCheckoutRecord;
  }

  const db = getLocalSqlite();
  db.prepare(
    `INSERT INTO billing_checkouts (id, user_id, plan_tier, expected_currency, expected_amount_cents, status, created_at)
     VALUES (?, ?, ?, 'USD', ?, 'pending', ?)`
  ).run(id, params.userId, params.planTier, expectedAmountCents, now);

  const row = db
    .prepare("SELECT * FROM billing_checkouts WHERE id = ?")
    .get(id) as Record<string, unknown>;
  return {
    id: String(row.id),
    user_id: String(row.user_id),
    plan_tier: row.plan_tier as BillingCheckoutRecord["plan_tier"],
    expected_currency: String(row.expected_currency),
    expected_amount_cents: Number(row.expected_amount_cents),
    status: row.status as BillingCheckoutRecord["status"],
    provider_payment_id: row.provider_payment_id ? String(row.provider_payment_id) : null,
    created_at: String(row.created_at),
  };
}

export async function getBillingCheckout(
  checkoutId: string
): Promise<BillingCheckoutRecord | null> {
  if (!checkoutId) return null;
  if (isSupabaseServerConfigured()) {
    const admin = requireCloudAdmin();
    const { data } = await admin
      .from("billing_checkouts")
      .select("*")
      .eq("id", checkoutId)
      .single();
    return (data as BillingCheckoutRecord) || null;
  }

  const db = getLocalSqlite();
  const row = db
    .prepare("SELECT * FROM billing_checkouts WHERE id = ?")
    .get(checkoutId) as Record<string, unknown> | undefined;
  if (!row) return null;
  return {
    id: String(row.id),
    user_id: String(row.user_id),
    plan_tier: row.plan_tier as BillingCheckoutRecord["plan_tier"],
    expected_currency: String(row.expected_currency),
    expected_amount_cents: Number(row.expected_amount_cents),
    status: row.status as BillingCheckoutRecord["status"],
    provider_payment_id: row.provider_payment_id ? String(row.provider_payment_id) : null,
    created_at: String(row.created_at),
  };
}

/**
 * Transactional Webhook Idempotency Guard:
 * Atomically claims `(eventId, paymentId)` so duplicate/replayed Razorpay webhooks
 * NEVER repeat upgrades or double-credit 35% partner commissions.
 */
export async function claimBillingWebhookEvent(params: {
  eventId: string;
  eventType: string;
  paymentId?: string | null;
  userId?: string | null;
  planTier?: string | null;
  amountCents?: number | null;
  currency?: string | null;
}): Promise<{ claimed: boolean }> {
  const now = new Date().toISOString();

  if (isSupabaseServerConfigured()) {
    const admin = requireCloudAdmin();
    const { error } = await admin.from("billing_events").insert({
      id: params.eventId,
      event_type: params.eventType,
      payment_id: params.paymentId || null,
      user_id: params.userId || null,
      plan_tier: params.planTier || null,
      amount_cents: params.amountCents ?? null,
      currency: params.currency || null,
      processed_at: now,
    });
    if (error) {
      if (error.code === "23505" || /duplicate|unique/i.test(error.message)) {
        return { claimed: false };
      }
      throw new Error(`Cloud billing idempotency check failed: ${error.message}`);
    }
    return { claimed: true };
  }

  const db = getLocalSqlite();
  try {
    db.prepare(
      `INSERT INTO billing_events (id, event_type, payment_id, user_id, plan_tier, amount_cents, currency, processed_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      params.eventId,
      params.eventType,
      params.paymentId || null,
      params.userId || null,
      params.planTier || null,
      params.amountCents ?? null,
      params.currency || null,
      now
    );
    return { claimed: true };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (/unique|constraint/i.test(msg)) {
      return { claimed: false };
    }
    throw err;
  }
}

export async function applyPlanUpgrade(params: {
  userId: string;
  planTier: PlanTier;
  razorpayCustomerId?: string | null;
  razorpaySubscriptionId?: string | null;
  periodEndIso?: string | null;
  paymentId?: string | null;
  checkoutId?: string | null;
}): Promise<UserProfile | null> {
  const limit = PLAN_LIMITS[params.planTier].storeLimit;
  const periodEnd =
    params.periodEndIso ||
    new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString();
  const now = new Date().toISOString();

  if (isSupabaseServerConfigured()) {
    const admin = requireCloudAdmin();
    const { data: updated, error } = await admin
      .from("profiles")
      .update({
        plan_tier: params.planTier,
        plan_status: "active",
        store_limit: limit,
        razorpay_customer_id: params.razorpayCustomerId || null,
        razorpay_subscription_id: params.razorpaySubscriptionId || null,
        current_period_end: periodEnd,
      })
      .eq("id", params.userId)
      .select("*")
      .single();
    if (error) throw new Error(`Cloud entitlement upgrade failed: ${error.message}`);

    if (params.checkoutId) {
      await admin
        .from("billing_checkouts")
        .update({
          status: "paid",
          provider_payment_id: params.paymentId || null,
          completed_at: now,
        })
        .eq("id", params.checkoutId);
    }

    if (updated && updated.referred_by_code && params.planTier !== "free") {
      const amt = PLAN_LIMITS[params.planTier].priceUsd;
      await admin.from("partner_referrals").upsert(
        {
          id: generateId("ref"),
          partner_code: updated.referred_by_code,
          referred_user_email: updated.email,
          plan_tier: params.planTier,
          amount_usd: amt,
          commission_usd: Number((amt * 0.35).toFixed(2)),
          payment_id: params.paymentId || null,
          status: "pending",
        },
        { onConflict: "payment_id", ignoreDuplicates: true }
      );
    }
    return updated ? rowToProfile(updated as Record<string, unknown>) : null;
  }

  const db = getLocalSqlite();
  db.prepare(
    `UPDATE profiles
     SET plan_tier = ?, plan_status = 'active', store_limit = ?,
         razorpay_customer_id = COALESCE(?, razorpay_customer_id),
         razorpay_subscription_id = COALESCE(?, razorpay_subscription_id),
         current_period_end = ?
     WHERE id = ?`
  ).run(
    params.planTier,
    limit,
    params.razorpayCustomerId || null,
    params.razorpaySubscriptionId || null,
    periodEnd,
    params.userId
  );

  if (params.checkoutId) {
    db.prepare(
      `UPDATE billing_checkouts
       SET status = 'paid', provider_payment_id = COALESCE(?, provider_payment_id), completed_at = ?
       WHERE id = ?`
    ).run(params.paymentId || null, now, params.checkoutId);
  }

  const row = db
    .prepare("SELECT * FROM profiles WHERE id = ?")
    .get(params.userId) as Record<string, unknown> | undefined;
  if (!row) return null;

  if (row.referred_by_code && params.planTier !== "free") {
    const amt = PLAN_LIMITS[params.planTier].priceUsd;
    db.prepare(
      `INSERT OR IGNORE INTO partner_referrals (id, partner_code, referred_user_email, plan_tier, amount_usd, commission_usd, payment_id, status, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', ?)`
    ).run(
      generateId("ref"),
      String(row.referred_by_code),
      String(row.email),
      params.planTier,
      amt,
      Number((amt * 0.35).toFixed(2)),
      params.paymentId || null,
      now
    );
  }
  return rowToProfile(row);
}

/**
 * Release an idempotency claim if the downstream DB entitlement write failed,
 * so Razorpay retries or user re-verifications cleanly finish upgrading the account
 * instead of silently returning `{ duplicate: true }` while stuck on the old plan.
 */
export async function releaseBillingWebhookClaim(eventId: string): Promise<void> {
  if (!eventId) return;
  try {
    if (isSupabaseServerConfigured()) {
      const admin = requireCloudAdmin();
      await admin.from("billing_events").delete().eq("id", eventId);
      return;
    }
    const db = getLocalSqlite();
    db.prepare("DELETE FROM billing_events WHERE id = ?").run(eventId);
  } catch {
    // non-fatal cleanup
  }
}

/**
 * Look up the owning user_id for a payment_id across `billing_events` and `billing_checkouts`
 * so payment-only refund webhooks (which omit `notes.user_id`) still revoke access reliably.
 */
export async function lookupUserIdByPaymentId(paymentId: string): Promise<string | null> {
  if (!paymentId) return null;
  if (isSupabaseServerConfigured()) {
    const admin = requireCloudAdmin();
    const { data: ev } = await admin
      .from("billing_events")
      .select("user_id")
      .eq("payment_id", paymentId)
      .not("user_id", "is", null)
      .limit(1)
      .maybeSingle();
    if (ev?.user_id) return String(ev.user_id);

    const { data: chk } = await admin
      .from("billing_checkouts")
      .select("user_id")
      .eq("provider_payment_id", paymentId)
      .limit(1)
      .maybeSingle();
    return chk?.user_id ? String(chk.user_id) : null;
  }

  const db = getLocalSqlite();
  const ev = db
    .prepare("SELECT user_id FROM billing_events WHERE payment_id = ? AND user_id IS NOT NULL LIMIT 1")
    .get(paymentId) as { user_id?: string } | undefined;
  if (ev?.user_id) return String(ev.user_id);

  const chk = db
    .prepare("SELECT user_id FROM billing_checkouts WHERE provider_payment_id = ? LIMIT 1")
    .get(paymentId) as { user_id?: string } | undefined;
  return chk?.user_id ? String(chk.user_id) : null;
}

/**
 * Dedicated complimentary Creator Grant helper (verified user ID, recorded separately from paid billing).
 * Grants Agency workspace limits: 15 monitored stores, 250 manual cloud audits/24h, no billing renewal date.
 */
export async function grantCreatorAccessByUserId(userId: string): Promise<UserProfile | null> {
  const limit = PLAN_LIMITS.agency.storeLimit;
  if (isSupabaseServerConfigured()) {
    const admin = requireCloudAdmin();
    const { data, error } = await admin
      .from("profiles")
      .update({
        plan_tier: "agency",
        plan_status: "active",
        store_limit: limit,
        razorpay_customer_id: "creator_grant",
        razorpay_subscription_id: "creator_grant",
        current_period_end: null,
      })
      .eq("id", userId)
      .select("*")
      .single();
    if (error) throw new Error(`Creator grant update failed: ${error.message}`);
    return data ? rowToProfile(data as Record<string, unknown>) : null;
  }

  const db = getLocalSqlite();
  db.prepare(
    `UPDATE profiles
     SET plan_tier = 'agency', plan_status = 'active', store_limit = ?,
         razorpay_customer_id = 'creator_grant', razorpay_subscription_id = 'creator_grant',
         current_period_end = NULL
     WHERE id = ?`
  ).run(limit, userId);
  const row = db.prepare("SELECT * FROM profiles WHERE id = ?").get(userId) as Record<string, unknown> | undefined;
  return row ? rowToProfile(row) : null;
}

/**
 * Handles subscription cancellations, payment failures (past_due), and refunds
 * (revokes paid entitlement and voids partner commission on refunded payments).
 * Hardening:
 * - Resolves payment-only refunds via `billing_events` / `billing_checkouts` lookup when `userId` is absent.
 * - Protects an already-active paid workspace from being downgraded to `past_due` on an unrelated failed upgrade order!
 */
export async function updateBillingEntitlementStatus(params: {
  userId?: string | null;
  razorpaySubscriptionId?: string | null;
  paymentId?: string | null;
  isSubscriptionEvent?: boolean;
  action: "cancel" | "past_due" | "refund";
}): Promise<UserProfile | null> {
  const isRevoke = params.action === "cancel" || params.action === "refund";
  const nextStatus: UserProfile["plan_status"] = isRevoke ? "canceled" : "past_due";

  let resolvedUserId = params.userId || null;
  if (!resolvedUserId && params.paymentId) {
    resolvedUserId = await lookupUserIdByPaymentId(params.paymentId);
  }

  const shouldSkipPastDueOnActivePaid = (profileRow: Record<string, unknown>): boolean => {
    if (params.action !== "past_due") return false;
    const currentTier = normalizePlanTier(profileRow.plan_tier);
    const currentStatus = String(profileRow.plan_status || "active");
    const activeSubId = profileRow.razorpay_subscription_id
      ? String(profileRow.razorpay_subscription_id)
      : null;

    // Never touch complimentary creator grants on payment failures
    if (activeSubId === "creator_grant") return true;

    // If user is ALREADY on an active paid plan and this failure is NOT for their active subscription,
    // do NOT break their existing workspace (e.g. a declined card on a separate upgrade attempt)!
    if (currentTier !== "free" && currentStatus === "active") {
      if (!params.isSubscriptionEvent && !params.razorpaySubscriptionId) return true;
      if (
        params.razorpaySubscriptionId &&
        activeSubId &&
        params.razorpaySubscriptionId !== activeSubId
      ) {
        return true;
      }
    }
    return false;
  };

  if (isSupabaseServerConfigured()) {
    const admin = requireCloudAdmin();
    let query = admin.from("profiles").select("*");
    if (resolvedUserId) query = query.eq("id", resolvedUserId);
    else if (params.razorpaySubscriptionId)
      query = query.eq("razorpay_subscription_id", params.razorpaySubscriptionId);
    else return null;

    const { data: match } = await query.single();
    if (!match?.id) return null;

    if (shouldSkipPastDueOnActivePaid(match as Record<string, unknown>)) {
      return rowToProfile(match as Record<string, unknown>);
    }

    const updateFields: Record<string, unknown> = { plan_status: nextStatus };
    if (isRevoke) {
      updateFields.plan_tier = "free";
      updateFields.store_limit = 0;
    }

    const { data: updated, error } = await admin
      .from("profiles")
      .update(updateFields)
      .eq("id", match.id)
      .select("*")
      .single();
    if (error) throw new Error(`Cloud entitlement revocation failed: ${error.message}`);

    if (params.action === "refund" && params.paymentId) {
      await admin
        .from("partner_referrals")
        .update({ status: "voided" })
        .eq("payment_id", params.paymentId);
    }
    return updated ? rowToProfile(updated as Record<string, unknown>) : null;
  }

  const db = getLocalSqlite();
  let targetRow: Record<string, unknown> | undefined;
  if (resolvedUserId) {
    targetRow = db
      .prepare("SELECT * FROM profiles WHERE id = ?")
      .get(resolvedUserId) as Record<string, unknown> | undefined;
  } else if (params.razorpaySubscriptionId) {
    targetRow = db
      .prepare("SELECT * FROM profiles WHERE razorpay_subscription_id = ?")
      .get(params.razorpaySubscriptionId) as Record<string, unknown> | undefined;
  }
  if (!targetRow?.id) return null;

  if (shouldSkipPastDueOnActivePaid(targetRow)) {
    return rowToProfile(targetRow);
  }

  if (isRevoke) {
    db.prepare(
      "UPDATE profiles SET plan_tier = 'free', store_limit = 0, plan_status = 'canceled' WHERE id = ?"
    ).run(String(targetRow.id));
  } else {
    db.prepare("UPDATE profiles SET plan_status = 'past_due' WHERE id = ?").run(
      String(targetRow.id)
    );
  }

  if (params.action === "refund" && params.paymentId) {
    db.prepare("UPDATE partner_referrals SET status = 'voided' WHERE payment_id = ?").run(
      params.paymentId
    );
  }

  const updated = db
    .prepare("SELECT * FROM profiles WHERE id = ?")
    .get(String(targetRow.id)) as Record<string, unknown>;
  return rowToProfile(updated);
}

/* ============================================================================
 * SUPPORT TICKETS (Customer Care & SLA Tracking)
 * ============================================================================ */

export async function createSupportTicketRecord(params: {
  user: UserProfile | null;
  email: string;
  category: string;
  storeDomain?: string;
  subject: string;
  message: string;
}): Promise<SupportTicket> {
  const id = generateId("tkt");
  const ticketCode = `PW-${crypto.randomInt(1000, 9999)}`;
  const tier: PlanTier = params.user?.plan_tier || "free";
  const priority: SupportTicket["priority"] =
    tier === "agency" || tier === "scale"
      ? "agency_priority"
      : tier === "starter"
        ? "store_standard"
        : "general";
  const now = new Date().toISOString();

  if (isSupabaseServerConfigured()) {
    const admin = requireCloudAdmin();
    const { data, error } = await admin
      .from("support_tickets")
      .insert({
        id,
        ticket_code: ticketCode,
        user_id: params.user?.id || null,
        email: params.email.trim().toLowerCase(),
        plan_tier: tier,
        priority,
        category: params.category,
        store_domain: params.storeDomain ? normalizeDomain(params.storeDomain) : null,
        subject: params.subject.trim(),
        message: params.message.trim(),
        status: "open",
      })
      .select("*")
      .single();
    if (error || !data) {
      throw new Error(`Cloud support ticket creation failed: ${error?.message || "Unknown"}`);
    }
    return data as SupportTicket;
  }

  const db = getLocalSqlite();
  db.prepare(
    `INSERT INTO support_tickets
     (id, ticket_code, user_id, email, plan_tier, priority, category, store_domain, subject, message, status, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'open', ?)`
  ).run(
    id,
    ticketCode,
    params.user?.id || null,
    params.email.trim().toLowerCase(),
    tier,
    priority,
    params.category,
    params.storeDomain ? normalizeDomain(params.storeDomain) : null,
    params.subject.trim(),
    params.message.trim(),
    now
  );

  const rawTicket = db
    .prepare("SELECT * FROM support_tickets WHERE id = ?")
    .get(id) as Record<string, unknown>;
  return { ...rawTicket } as unknown as SupportTicket;
}

export async function listUserSupportTickets(userId: string): Promise<SupportTicket[]> {
  if (isSupabaseServerConfigured()) {
    const supabase = await createSupabaseServerClient();
    if (!supabase) return [];
    const { data } = await supabase
      .from("support_tickets")
      .select("*")
      .eq("user_id", userId)
      .order("created_at", { ascending: false });
    return (data || []) as SupportTicket[];
  }
  const db = getLocalSqlite();
  const rows = db
    .prepare("SELECT * FROM support_tickets WHERE user_id = ? ORDER BY created_at DESC")
    .all(userId) as Record<string, unknown>[];
  return rows.map((r) => ({ ...r })) as unknown as SupportTicket[];
}

/* ============================================================================
 * PARTNER / CREATOR PROGRAM (35% Lifetime Recurring)
 * ============================================================================ */

export async function activatePartnerAccount(
  user: UserProfile,
  desiredCode?: string
): Promise<{ partnerCode?: string; error?: string }> {
  const baseSlug = (
    desiredCode ||
    user.full_name ||
    user.email.split("@")[0]
  )
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "")
    .slice(0, 18);
  const code = baseSlug.length >= 3 ? baseSlug : `pw${crypto.randomInt(100, 999)}`;

  if (isSupabaseServerConfigured()) {
    const supabase = await createSupabaseServerClient();
    if (!supabase) return { error: "Database unavailable." };
    const { error } = await supabase
      .from("profiles")
      .update({ is_partner: true, partner_code: code })
      .eq("id", user.id);
    if (error) return { error: "Partner code is already taken. Try a different handle." };
    return { partnerCode: code };
  }

  const db = getLocalSqlite();
  try {
    db.prepare(
      "UPDATE profiles SET is_partner = 1, partner_code = ? WHERE id = ?"
    ).run(code, user.id);
    return { partnerCode: code };
  } catch {
    return { error: "Partner code is already taken. Try a different handle." };
  }
}

function summarizePartnerLedger(referrals: PartnerReferral[]): {
  pendingUsd: number;
  payableUsd: number;
  paidUsd: number;
  voidedUsd: number;
  monthlyRecurringUsd: number;
} {
  let pending = 0;
  let payable = 0;
  let paid = 0;
  let voided = 0;
  for (const r of referrals) {
    const amt = Number(r.commission_usd || 0);
    if (!Number.isFinite(amt) || amt <= 0) continue;
    const st = String(r.status || "pending").toLowerCase();
    if (st === "voided" || st === "refunded") voided += amt;
    else if (st === "paid") paid += amt;
    else if (st === "payable") payable += amt;
    else pending += amt;
  }
  // Verified net earned strictly includes cleared `payable` + `paid` receipts (excludes pending & voided/refunded!)
  const verifiedEarned = payable + paid;
  return {
    pendingUsd: Number(pending.toFixed(2)),
    payableUsd: Number(payable.toFixed(2)),
    paidUsd: Number(paid.toFixed(2)),
    voidedUsd: Number(voided.toFixed(2)),
    monthlyRecurringUsd: Number(verifiedEarned.toFixed(2)),
  };
}

export async function getPartnerPortalData(partnerCode: string): Promise<{
  clicks: number;
  referrals: PartnerReferral[];
  monthlyRecurringUsd: number;
  pendingUsd: number;
  payableUsd: number;
  paidUsd: number;
  voidedUsd: number;
}> {
  if (isSupabaseServerConfigured()) {
    const admin = createSupabaseAdminClient();
    const client = admin || (await createSupabaseServerClient());
    if (!client) {
      return {
        clicks: 0,
        referrals: [],
        monthlyRecurringUsd: 0,
        pendingUsd: 0,
        payableUsd: 0,
        paidUsd: 0,
        voidedUsd: 0,
      };
    }
    const [{ count: clicks }, { data: refs }] = await Promise.all([
      client
        .from("partner_clicks")
        .select("*", { count: "exact", head: true })
        .eq("partner_code", partnerCode),
      client
        .from("partner_referrals")
        .select("*")
        .eq("partner_code", partnerCode)
        .order("created_at", { ascending: false }),
    ]);
    const list = (refs || []) as PartnerReferral[];
    const ledger = summarizePartnerLedger(list);
    return { clicks: clicks || 0, referrals: list, ...ledger };
  }

  const db = getLocalSqlite();
  const clickRow = db
    .prepare("SELECT COUNT(*) as c FROM partner_clicks WHERE partner_code = ?")
    .get(partnerCode) as { c: number };
  const rawReferrals = db
    .prepare(
      "SELECT * FROM partner_referrals WHERE partner_code = ? ORDER BY created_at DESC"
    )
    .all(partnerCode) as Record<string, unknown>[];
  const referrals = rawReferrals.map((r) => ({
    ...r,
    amount_usd: Number(r.amount_usd ?? 0),
    commission_usd: Number(r.commission_usd ?? 0),
  })) as unknown as PartnerReferral[];
  const ledger = summarizePartnerLedger(referrals);
  return { clicks: Number(clickRow?.c || 0), referrals, ...ledger };
}

/* ============================================================================
 * LIVE PURCHASE & ORDER RECONCILIATION TELEMETRY (Zero Shopper PII)
 * ============================================================================ */

function getTelemetryHmacKey(): string | null {
  const explicit =
    process.env.SCANNER_WEBHOOK_SECRET?.trim() ||
    process.env.PIXELWARDEN_SESSION_SECRET?.trim() ||
    process.env.SUPABASE_SERVICE_ROLE_KEY?.trim();
  if (explicit) return explicit;
  if (process.env.NODE_ENV === "production") return null;
  return "pw-telemetry-ingest-local-dev";
}

export function deriveStoreIngestToken(storeId: string): string {
  const key = getTelemetryHmacKey();
  if (!key) return "";
  return crypto
    .createHmac("sha256", key)
    .update(`ingest::${storeId}`)
    .digest("hex")
    .slice(0, 32);
}

export function verifyStoreIngestToken(storeId: string, token: string): boolean {
  if (!storeId || !token) return false;
  const expected = deriveStoreIngestToken(storeId);
  if (!expected) return false;
  const a = Buffer.from(expected);
  const b = Buffer.from(token.trim());
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function isMissingTelemetryTable(errMsg: string): boolean {
  return /(PGRST205|42P01|telemetry_events.*does not exist|Could not find the table)/i.test(
    errMsg || ""
  );
}

export function sanitizeOrderRef(raw: unknown): string {
  const cleaned = String(raw || "")
    .trim()
    .replace(/^#/, "")
    .replace(/[^a-zA-Z0-9_-]/g, "")
    .slice(0, 48);
  return cleaned;
}

export async function recordTelemetryEvent(params: {
  storeId: string;
  userId: string;
  eventKind: TelemetryEventKind;
  orderRef: string;
  valueAmount?: number;
  currency?: string;
  hasGa4Purchase?: boolean;
  hasMetaPurchase?: boolean;
  hasMetaEventId?: boolean;
  metaBrowserEventId?: string | null;
  metaServerEventId?: string | null;
}): Promise<{ ok: boolean; tableReady: boolean; error?: string }> {
  const orderRef = sanitizeOrderRef(params.orderRef);
  if (!orderRef) {
    return { ok: false, tableReady: true, error: "Invalid order reference." };
  }

  const rawVal = Number(params.valueAmount ?? 0);
  const valueAmount = Number.isFinite(rawVal) && rawVal >= 0 ? Math.min(rawVal, 1_000_000) : 0;
  const rawCur = String(params.currency || "USD").trim().toUpperCase();
  const currency = /^[A-Z]{3}$/.test(rawCur) ? rawCur : "USD";
  const hasGa4 = Boolean(params.hasGa4Purchase);
  const hasMeta = Boolean(params.hasMetaPurchase);
  const metaBrowserEventId = params.metaBrowserEventId
    ? String(params.metaBrowserEventId).trim().slice(0, 128)
    : null;
  const metaServerEventId = params.metaServerEventId
    ? String(params.metaServerEventId).trim().slice(0, 128)
    : null;
  // Deduplication is ONLY verified when BOTH matching browser + server event IDs exist!
  const hasEid = Boolean(
    metaBrowserEventId && metaServerEventId && metaBrowserEventId === metaServerEventId
  );
  const now = new Date().toISOString();

  if (isSupabaseServerConfigured()) {
    const admin = createSupabaseAdminClient();
    if (!admin) {
      return { ok: false, tableReady: false, error: "Supabase admin client unavailable." };
    }
    // Monotonically merge with any existing row for (store_id, event_kind, order_ref)
    // so late-arriving OR out-of-order telemetry flushes NEVER clobber accepted evidence!
    const { data: existingRow } = await admin
      .from("telemetry_events")
      .select(
        "has_ga4_purchase, has_meta_purchase, has_meta_event_id, meta_browser_event_id, meta_server_event_id"
      )
      .eq("store_id", params.storeId)
      .eq("event_kind", params.eventKind)
      .eq("order_ref", orderRef)
      .maybeSingle();

    const mergedGa4 = Boolean(existingRow?.has_ga4_purchase || hasGa4);
    const mergedMeta = Boolean(existingRow?.has_meta_purchase || hasMeta);
    const mergedBrowserEid =
      metaBrowserEventId ||
      (existingRow?.meta_browser_event_id ? String(existingRow.meta_browser_event_id) : null);
    const mergedServerEid =
      metaServerEventId ||
      (existingRow?.meta_server_event_id ? String(existingRow.meta_server_event_id) : null);
    const mergedHasEid = Boolean(
      existingRow?.has_meta_event_id ||
        (mergedBrowserEid && mergedServerEid && mergedBrowserEid === mergedServerEid)
    );

    const baseRow = {
      id: generateId("tel"),
      store_id: params.storeId,
      user_id: params.userId,
      event_kind: params.eventKind,
      order_ref: orderRef,
      value_amount: valueAmount,
      currency,
      has_ga4_purchase: mergedGa4,
      has_meta_purchase: mergedMeta,
      has_meta_event_id: mergedHasEid,
      recorded_at: now,
    };
    let { error } = await admin.from("telemetry_events").upsert(
      {
        ...baseRow,
        meta_browser_event_id: mergedBrowserEid,
        meta_server_event_id: mergedServerEid,
      },
      { onConflict: "store_id,event_kind,order_ref" }
    );
    if (error && /meta_browser_event_id|meta_server_event_id/i.test(error.message)) {
      const retry = await admin
        .from("telemetry_events")
        .upsert(baseRow, { onConflict: "store_id,event_kind,order_ref" });
      error = retry.error;
    }
    if (error) {
      if (isMissingTelemetryTable(error.message)) {
        return { ok: false, tableReady: false, error: "Telemetry table migration pending." };
      }
      return { ok: false, tableReady: true, error: error.message };
    }
    return { ok: true, tableReady: true };
  }

  const db = getLocalSqlite();
  db.prepare(
    `INSERT INTO telemetry_events
       (id, store_id, user_id, event_kind, order_ref, value_amount, currency, has_ga4_purchase, has_meta_purchase, has_meta_event_id, meta_browser_event_id, meta_server_event_id, recorded_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(store_id, event_kind, order_ref) DO UPDATE SET
       value_amount = excluded.value_amount,
       currency = excluded.currency,
       has_ga4_purchase = max(telemetry_events.has_ga4_purchase, excluded.has_ga4_purchase),
       has_meta_purchase = max(telemetry_events.has_meta_purchase, excluded.has_meta_purchase),
       has_meta_event_id = max(telemetry_events.has_meta_event_id, excluded.has_meta_event_id),
       meta_browser_event_id = COALESCE(excluded.meta_browser_event_id, telemetry_events.meta_browser_event_id),
       meta_server_event_id = COALESCE(excluded.meta_server_event_id, telemetry_events.meta_server_event_id)`
  ).run(
    generateId("tel"),
    params.storeId,
    params.userId,
    params.eventKind,
    orderRef,
    valueAmount,
    currency,
    hasGa4 ? 1 : 0,
    hasMeta ? 1 : 0,
    hasEid ? 1 : 0,
    metaBrowserEventId,
    metaServerEventId,
    now
  );
  return { ok: true, tableReady: true };
}

export async function getStorePurchaseReconciliation(
  userId: string,
  storeId: string,
  windowDays = 7
): Promise<PurchaseReconciliationStats | null> {
  const store = await getMonitoredStoreById(storeId);
  if (!store || store.user_id !== userId) return null;

  const ingestToken = deriveStoreIngestToken(store.id);
  const sinceIso = new Date(Date.now() - windowDays * 24 * 60 * 60 * 1000).toISOString();
  let rows: Array<Record<string, unknown>> = [];
  let tableReady = true;

  if (isSupabaseServerConfigured()) {
    const admin = createSupabaseAdminClient();
    const client = admin || (await createSupabaseServerClient());
    if (client) {
      // Paginate across the ENTIRE reporting window (never capped at 500 or 1,000 rows!)
      const pageSize = 1000;
      let offset = 0;
      while (true) {
        const { data, error } = await client
          .from("telemetry_events")
          .select("*")
          .eq("store_id", store.id)
          .gte("recorded_at", sinceIso)
          .order("id", { ascending: true })
          .range(offset, offset + pageSize - 1);
        if (error) {
          if (isMissingTelemetryTable(error.message)) {
            tableReady = false;
          }
          break;
        }
        const batch = (data || []) as Array<Record<string, unknown>>;
        rows.push(...batch);
        if (batch.length < pageSize) break;
        offset += pageSize;
      }
    }
  } else {
    // Aggregate the ENTIRE reporting window directly in SQLite (ZERO 500-row truncation!)
    const db = getLocalSqlite();
    const aggRow = db
      .prepare(
        `WITH per_order AS (
           SELECT
             order_ref,
             MAX(CASE WHEN event_kind = 'shopify_order' THEN 1 ELSE 0 END) AS has_order,
             MAX(CASE WHEN event_kind = 'checkout_pixel' THEN 1 ELSE 0 END) AS has_pixel,
             MAX(CASE WHEN event_kind = 'checkout_pixel' AND has_ga4_purchase = 1 THEN 1 ELSE 0 END) AS has_ga4,
             MAX(CASE WHEN event_kind = 'checkout_pixel' AND has_meta_purchase = 1 THEN 1 ELSE 0 END) AS has_meta,
             MAX(meta_browser_event_id) AS browser_eid,
             MAX(meta_server_event_id) AS server_eid
           FROM telemetry_events
           WHERE store_id = ? AND recorded_at >= ?
           GROUP BY order_ref
         )
         SELECT
           COALESCE(SUM(has_order), 0) AS shopifyOrdersCount,
           COALESCE(SUM(has_pixel), 0) AS checkoutPixelsCount,
           COALESCE(SUM(CASE WHEN has_order = 1 AND has_pixel = 1 THEN 1 ELSE 0 END), 0) AS matchedOrdersCount,
           COALESCE(SUM(has_ga4), 0) AS ga4PurchaseCount,
           COALESCE(SUM(has_meta), 0) AS metaPurchaseCount,
           COALESCE(SUM(CASE WHEN browser_eid IS NOT NULL AND browser_eid != '' AND server_eid IS NOT NULL AND browser_eid = server_eid THEN 1 ELSE 0 END), 0) AS metaEventIdPairedCount
         FROM per_order`
      )
      .get(store.id, sinceIso) as Record<string, unknown> | undefined;

    const recentAggRows = db
      .prepare(
        `SELECT
           order_ref,
           MAX(value_amount) AS value_amount,
           MAX(currency) AS currency,
           MAX(CASE WHEN event_kind = 'shopify_order' THEN 1 ELSE 0 END) AS shopify_order_seen,
           MAX(CASE WHEN event_kind = 'checkout_pixel' THEN 1 ELSE 0 END) AS checkout_pixel_seen,
           MAX(CASE WHEN event_kind = 'checkout_pixel' AND has_ga4_purchase = 1 THEN 1 ELSE 0 END) AS has_ga4_purchase,
           MAX(CASE WHEN event_kind = 'checkout_pixel' AND has_meta_purchase = 1 THEN 1 ELSE 0 END) AS has_meta_purchase,
           MAX(meta_browser_event_id) AS meta_browser_event_id,
           MAX(meta_server_event_id) AS meta_server_event_id,
           MAX(recorded_at) AS recorded_at
         FROM telemetry_events
         WHERE store_id = ? AND recorded_at >= ?
         GROUP BY order_ref
         ORDER BY MAX(recorded_at) DESC
         LIMIT 12`
      )
      .all(store.id, sinceIso) as Array<Record<string, unknown>>;

    const shopifyOrdersCount = Number(aggRow?.shopifyOrdersCount ?? 0);
    const checkoutPixelsCount = Number(aggRow?.checkoutPixelsCount ?? 0);
    const matchedOrdersCount = Number(aggRow?.matchedOrdersCount ?? 0);
    const ga4PurchaseCount = Number(aggRow?.ga4PurchaseCount ?? 0);
    const metaPurchaseCount = Number(aggRow?.metaPurchaseCount ?? 0);
    const metaEventIdPairedCount = Number(aggRow?.metaEventIdPairedCount ?? 0);
    const matchRatePct =
      shopifyOrdersCount > 0
        ? Math.round((matchedOrdersCount / shopifyOrdersCount) * 100)
        : null;

    const recentOrders: PurchaseReconciliationRow[] = recentAggRows.map((r) => {
      const bEid = r.meta_browser_event_id ? String(r.meta_browser_event_id).trim() : null;
      const sEid = r.meta_server_event_id ? String(r.meta_server_event_id).trim() : null;
      return {
        orderRef: String(r.order_ref),
        valueAmount: Number(r.value_amount ?? 0),
        currency: String(r.currency || "USD"),
        shopifyOrderSeen: Boolean(r.shopify_order_seen),
        checkoutPixelSeen: Boolean(r.checkout_pixel_seen),
        hasGa4Purchase: Boolean(r.has_ga4_purchase),
        hasMetaPurchase: Boolean(r.has_meta_purchase),
        hasMetaEventId: Boolean(bEid && sEid && bEid === sEid),
        metaBrowserEventId: bEid,
        metaServerEventId: sEid,
        recordedAt: String(r.recorded_at || new Date().toISOString()),
      };
    });

    return {
      storeId: store.id,
      domain: store.domain,
      tableReady,
      ingestToken,
      windowDays,
      shopifyOrdersCount,
      checkoutPixelsCount,
      matchedOrdersCount,
      matchRatePct,
      ga4PurchaseCount,
      metaPurchaseCount,
      metaEventIdPairedCount,
      recentOrders,
    };
  }

  const byOrder = new Map<string, PurchaseReconciliationRow>();
  let shopifyOrdersCount = 0;
  let checkoutPixelsCount = 0;
  let ga4PurchaseCount = 0;
  let metaPurchaseCount = 0;
  let metaEventIdPairedCount = 0;

  for (const r of rows) {
    const kind = String(r.event_kind) as TelemetryEventKind;
    const orderRef = String(r.order_ref || "");
    if (!orderRef) continue;

    const existing = byOrder.get(orderRef) || {
      orderRef,
      valueAmount: Number(r.value_amount ?? 0),
      currency: String(r.currency || "USD"),
      shopifyOrderSeen: false,
      checkoutPixelSeen: false,
      hasGa4Purchase: false,
      hasMetaPurchase: false,
      hasMetaEventId: false,
      metaBrowserEventId: null,
      metaServerEventId: null,
      recordedAt: String(r.recorded_at || new Date().toISOString()),
    };

    if (r.meta_browser_event_id && !existing.metaBrowserEventId) {
      existing.metaBrowserEventId = String(r.meta_browser_event_id).trim();
    }
    if (r.meta_server_event_id && !existing.metaServerEventId) {
      existing.metaServerEventId = String(r.meta_server_event_id).trim();
    }

    if (kind === "shopify_order") {
      existing.shopifyOrderSeen = true;
      shopifyOrdersCount++;
    } else if (kind === "checkout_pixel") {
      existing.checkoutPixelSeen = true;
      checkoutPixelsCount++;
      if (Boolean(r.has_ga4_purchase)) {
        existing.hasGa4Purchase = true;
        ga4PurchaseCount++;
      }
      if (Boolean(r.has_meta_purchase)) {
        existing.hasMetaPurchase = true;
        metaPurchaseCount++;
      }
    }

    if (Number(r.value_amount ?? 0) > 0 && existing.valueAmount === 0) {
      existing.valueAmount = Number(r.value_amount);
    }
    byOrder.set(orderRef, existing);
  }

  // Strictly count Meta CAPI deduplication ONLY when BOTH browser + server event IDs
  // were observed AND match for that exact order!
  for (const row of byOrder.values()) {
    const dedupMatched = Boolean(
      row.metaBrowserEventId &&
        row.metaServerEventId &&
        row.metaBrowserEventId === row.metaServerEventId
    );
    row.hasMetaEventId = dedupMatched;
    if (dedupMatched) {
      metaEventIdPairedCount++;
    }
  }

  const allOrders = [...byOrder.values()].sort(
    (a, b) => Date.parse(b.recordedAt) - Date.parse(a.recordedAt)
  );
  const matchedOrdersCount = allOrders.filter(
    (o) => o.shopifyOrderSeen && o.checkoutPixelSeen
  ).length;
  const matchRatePct =
    shopifyOrdersCount > 0
      ? Math.round((matchedOrdersCount / shopifyOrdersCount) * 100)
      : null;

  return {
    storeId: store.id,
    domain: store.domain,
    tableReady,
    ingestToken,
    windowDays,
    shopifyOrdersCount,
    checkoutPixelsCount,
    matchedOrdersCount,
    matchRatePct,
    ga4PurchaseCount,
    metaPurchaseCount,
    metaEventIdPairedCount,
    recentOrders: allOrders.slice(0, 12),
  };
}
