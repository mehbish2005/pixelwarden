"use client";

import React, { useEffect, useRef, useState } from "react";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import {
  Activity,
  ArrowRight,
  Bell,
  BellOff,
  Check,
  Copy,
  ExternalLink,
  FileText,
  Plus,
  RefreshCw,
  Search,
  SlidersHorizontal,
  Trash2,
} from "lucide-react";
import { BrandMark } from "./BrandMark";
import { SupportTicketForm } from "./SupportTicketForm";
import { evaluateScanCoverage } from "@/lib/diagnostics";
import {
  PLAN_LIMITS,
  type MonitoredStore,
  type PlanTier,
  type PurchaseReconciliationStats,
  type ScanRecord,
  type SupportTicket,
  type UserProfile,
} from "@/lib/types";

interface DashboardClientProps {
  initialUser: UserProfile;
  initialStores: MonitoredStore[];
  initialScans: ScanRecord[];
  initialTickets: SupportTicket[];
  initialUsedScans24h?: number;
  authMode: "supabase-cloud" | "local-sqlite";
  liveRazorpayConfigured: boolean;
}

function formatUtcShort(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "—";
  const formatted = new Intl.DateTimeFormat("en-US", {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
    timeZone: "UTC",
  }).format(d);
  return `${formatted} UTC`;
}

interface StoreReconciliationData extends PurchaseReconciliationStats {
  webhookUrl: string;
  customPixelSnippet: string;
}

type TabKey = "stores" | "audits" | "billing" | "support";

interface StoreHistoryData {
  metrics7d: {
    totalChecks: number;
    verifiedPasses: number;
    criticalFailures: number;
    partialOrFailed: number;
    cleanRatePct: number;
  };
  incidents: Array<{
    code: string;
    pixelId: string | null;
    firstSeenAt: string;
    lastSeenAt: string;
    resolvedAt: string | null;
    status: "active" | "resolved";
    scanId: string;
  }>;
  weeklySummaryText: string;
}

function formatNextCheckStatus(
  lastScannedAt: string | null,
  intervalHours: number | null
): { label: string; overdue: boolean } {
  if (!intervalHours) return { label: "On-demand only", overdue: false };
  if (!lastScannedAt) return { label: "Queued now", overdue: false };
  const lastMs = Date.parse(lastScannedAt);
  if (!Number.isFinite(lastMs)) return { label: `Every ${intervalHours}h`, overdue: false };
  const nextMs = lastMs + intervalHours * 60 * 60 * 1000;
  const diffMins = Math.round((nextMs - Date.now()) / 60_000);
  if (diffMins <= -120) {
    const overdueHrs = Math.round(Math.abs(diffMins) / 60);
    return { label: `Overdue by ${overdueHrs}h`, overdue: true };
  }
  if (diffMins <= 0) return { label: "Due next hourly run", overdue: false };
  if (diffMins < 60) return { label: `Next in ${diffMins}m`, overdue: false };
  const hrs = Math.floor(diffMins / 60);
  const mins = diffMins % 60;
  return {
    label: mins > 0 ? `Next in ${hrs}h ${mins}m` : `Next in ${hrs}h`,
    overdue: false,
  };
}

export function DashboardClient({
  initialUser,
  initialStores,
  initialScans,
  initialTickets,
  initialUsedScans24h = 0,
  authMode,
  liveRazorpayConfigured,
}: DashboardClientProps) {
  const router = useRouter();
  const searchParams = useSearchParams();
  const initialTabParam = (searchParams.get("tab") as TabKey) || "stores";
  const prefillDomain = searchParams.get("addDomain") || "";

  const [tab, setTab] = useState<TabKey>(
    ["stores", "audits", "billing", "support"].includes(initialTabParam)
      ? initialTabParam
      : "stores"
  );
  const [user, setUser] = useState<UserProfile>(initialUser);
  const [stores, setStores] = useState<MonitoredStore[]>(initialStores);
  const [scans, setScans] = useState<ScanRecord[]>(initialScans);
  const [tickets, setTickets] = useState<SupportTicket[]>(initialTickets);

  // Add Store form state
  const [newDomain, setNewDomain] = useState(prefillDomain);
  const [newLabel, setNewLabel] = useState("");
  const [newAlertEmail, setNewAlertEmail] = useState(initialUser.email);
  const [addingStore, setAddingStore] = useState(false);
  const [storeError, setStoreError] = useState<string | null>(null);
  const [storeNotice, setStoreNotice] = useState<string | null>(null);

  // Quick On-Demand Audit state
  const [quickDomain, setQuickDomain] = useState("");
  const [runningQuick, setRunningQuick] = useState(false);

  // Row actions, inline baseline editor & weekly summary drawer
  const [scanningStoreId, setScanningStoreId] = useState<string | null>(null);
  const [togglingAlertId, setTogglingAlertId] = useState<string | null>(null);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [storeFilter, setStoreFilter] = useState("");
  const [statusFilter, setStatusFilter] = useState<"all" | "fail" | "pass">("all");
  const [usedScans24h, setUsedScans24h] = useState<number>(initialUsedScans24h);
  const [editingBaselineId, setEditingBaselineId] = useState<string | null>(null);
  const [baseGa4Input, setBaseGa4Input] = useState("");
  const [baseMetaInput, setBaseMetaInput] = useState("");
  const [basePinnedInput, setBasePinnedInput] = useState("");
  const [savingBaseline, setSavingBaseline] = useState(false);

  const [historyStoreId, setHistoryStoreId] = useState<string | null>(null);
  const [historyData, setHistoryData] = useState<StoreHistoryData | null>(null);
  const [loadingHistory, setLoadingHistory] = useState(false);
  const [copiedSummaryId, setCopiedSummaryId] = useState<string | null>(null);

  const [reconStoreId, setReconStoreId] = useState<string | null>(null);
  const [reconData, setReconData] = useState<StoreReconciliationData | null>(null);
  const [loadingRecon, setLoadingRecon] = useState(false);
  const [copiedReconKey, setCopiedReconKey] = useState<string | null>(null);

  // Billing upgrade state
  const [upgradingTier, setUpgradingTier] = useState<PlanTier | null>(null);
  const [billingMessage, setBillingMessage] = useState<string | null>(null);
  const autoCheckoutTriggeredRef = useRef(false);

  // Auto-open Razorpay Checkout immediately when arriving from a homepage pricing CTA (?checkout=1)
  useEffect(() => {
    if (autoCheckoutTriggeredRef.current) return;
    if (searchParams.get("checkout") !== "1") return;
    const rawHighlight = (searchParams.get("highlight") || "").toLowerCase();
    if (
      rawHighlight !== "starter" &&
      rawHighlight !== "agency" &&
      rawHighlight !== "scale"
    ) {
      return;
    }
    const target = rawHighlight as "starter" | "agency" | "scale";
    if (user.plan_tier === target) return;

    autoCheckoutTriggeredRef.current = true;
    setTab("billing");
    if (typeof window !== "undefined") {
      const cleaned = new URL(window.location.href);
      cleaned.searchParams.delete("checkout");
      window.history.replaceState({}, "", cleaned.pathname + cleaned.search);
    }
    void handleUpgrade(target);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [searchParams, user.plan_tier]);

  const planInfo = PLAN_LIMITS[user.plan_tier];
  const remainingDailyScans = Math.max(0, planInfo.dailyFreeScans - usedScans24h);
  const failingCount = stores.filter((s) => s.last_status === "fail").length;
  const passingCount = stores.filter((s) => s.last_status === "pass").length;
  const auditPassCount = scans.filter((sc) => {
    if (sc.status !== "completed") return false;
    return evaluateScanCoverage(sc).verdict === "pass";
  }).length;
  const auditFailCount = scans.filter((sc) => {
    if (sc.status !== "completed") return false;
    return evaluateScanCoverage(sc).verdict === "fail";
  }).length;
  const verifiedReceiptsCount = scans.filter(
    (sc) => sc.status === "completed" && Boolean(sc.retest_of_scan_id) && sc.bug_count === 0
  ).length;
  const fleetHealthPct =
    stores.length > 0 ? Math.round((passingCount / stores.length) * 100) : null;

  const hasPendingWork =
    stores.some((s) => s.last_status === "pending") ||
    scans.some((sc) => sc.status === "queued" || sc.status === "running");

  useEffect(() => {
    if (!hasPendingWork) return;
    const timer = setInterval(async () => {
      try {
        const [stRes, scRes] = await Promise.all([
          fetch("/api/stores", { cache: "no-store" }),
          fetch("/api/scans", { cache: "no-store" }),
        ]);
        if (stRes.ok) {
          const stData = await stRes.json();
          if (Array.isArray(stData.stores)) setStores(stData.stores);
        }
        if (scRes.ok) {
          const scData = await scRes.json();
          if (Array.isArray(scData.scans)) setScans(scData.scans);
        }
      } catch {
        // Retry next tick
      }
    }, 4000);
    return () => clearInterval(timer);
  }, [hasPendingWork]);

  const filteredStores = stores.filter((s) => {
    if (statusFilter === "fail" && s.last_status !== "fail") return false;
    if (statusFilter === "pass" && s.last_status !== "pass") return false;
    if (storeFilter.trim()) {
      const q = storeFilter.trim().toLowerCase();
      return s.domain.toLowerCase().includes(q) || s.label.toLowerCase().includes(q);
    }
    return true;
  });

  function handleOpenBaselineEditor(store: MonitoredStore) {
    if (editingBaselineId === store.id) {
      setEditingBaselineId(null);
      return;
    }
    setHistoryStoreId(null);
    setReconStoreId(null);
    setEditingBaselineId(store.id);
    setBaseGa4Input((store.expected_ga4_ids || []).join(", "));
    setBaseMetaInput((store.expected_meta_ids || []).join(", "));
    setBasePinnedInput(store.pinned_product_url || "");
    setStoreError(null);
  }

  async function handleSaveBaseline(storeId: string) {
    setSavingBaseline(true);
    setStoreError(null);
    setStoreNotice(null);
    try {
      const res = await fetch(`/api/stores/${storeId}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          expectedGa4Ids: baseGa4Input,
          expectedMetaIds: baseMetaInput,
          pinnedProductUrl: basePinnedInput.trim() || null,
        }),
      });
      const data = await res.json();
      if (!res.ok) {
        setStoreError(data.error || "Could not save store baseline.");
      } else if (data.store) {
        setStores((prev) =>
          prev.map((item) => (item.id === storeId ? data.store : item))
        );
        setStoreNotice(
          `Saved expected pixel baseline & pinned product URL for ${data.store.domain}.`
        );
        setEditingBaselineId(null);
      }
    } catch {
      setStoreError("Network error while saving store baseline.");
    } finally {
      setSavingBaseline(false);
    }
  }

  async function handleOpenHistory(store: MonitoredStore) {
    if (historyStoreId === store.id) {
      setHistoryStoreId(null);
      return;
    }
    setEditingBaselineId(null);
    setReconStoreId(null);
    setHistoryStoreId(store.id);
    setLoadingHistory(true);
    setHistoryData(null);
    try {
      const res = await fetch(`/api/stores/${store.id}/history`, {
        cache: "no-store",
      });
      if (res.ok) {
        const data = await res.json();
        setHistoryData({
          metrics7d: data.metrics7d,
          incidents: data.incidents || [],
          weeklySummaryText: data.weeklySummaryText || "",
        });
      }
    } finally {
      setLoadingHistory(false);
    }
  }

  async function handleOpenReconciliation(store: MonitoredStore) {
    if (reconStoreId === store.id) {
      setReconStoreId(null);
      return;
    }
    setEditingBaselineId(null);
    setHistoryStoreId(null);
    setReconStoreId(store.id);
    setLoadingRecon(true);
    setReconData(null);
    try {
      const res = await fetch(`/api/stores/${store.id}/reconciliation`, {
        cache: "no-store",
      });
      if (res.ok) {
        const data = (await res.json()) as StoreReconciliationData;
        setReconData(data);
      }
    } finally {
      setLoadingRecon(false);
    }
  }

  function handleCopyReconSnippet(key: string, text: string) {
    if (typeof window === "undefined") return;
    navigator.clipboard?.writeText(text).catch(() => {});
    setCopiedReconKey(key);
    setTimeout(() => setCopiedReconKey(null), 2500);
  }

  function handleCopyWeeklySummary(storeId: string, text: string) {
    if (typeof window === "undefined") return;
    navigator.clipboard?.writeText(text).catch(() => {});
    setCopiedSummaryId(storeId);
    setTimeout(() => setCopiedSummaryId(null), 2500);
  }

  async function handleToggleAlerts(store: MonitoredStore) {
    setTogglingAlertId(store.id);
    try {
      const res = await fetch(`/api/stores/${store.id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ alertsEnabled: !store.alerts_enabled }),
      });
      if (res.ok) {
        const data = await res.json();
        setStores((prev) =>
          prev.map((item) => (item.id === store.id ? data.store : item))
        );
      }
    } finally {
      setTogglingAlertId(null);
    }
  }

  async function handleLogout() {
    await fetch("/api/auth/logout", { method: "POST" });
    router.push("/login");
    router.refresh();
  }

  async function handleAddStore(e: React.FormEvent) {
    e.preventDefault();
    setStoreError(null);
    setStoreNotice(null);
    setAddingStore(true);
    try {
      const res = await fetch("/api/stores", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          domain: newDomain,
          label: newLabel || newDomain,
          alertEmail: newAlertEmail || user.email,
        }),
      });
      const data = await res.json();
      if (!res.ok) {
        setStoreError(data.error || "Unable to add store.");
        if (data.code === "UPGRADE_REQUIRED" || data.code === "QUOTA_EXCEEDED") {
          setTab("billing");
        }
        setAddingStore(false);
        return;
      }
      setStores((prev) => [data.store, ...prev]);
      if (data.initialScan) {
        setScans((prev) => [data.initialScan, ...prev]);
      }
      setNewDomain("");
      setNewLabel("");
      if (data.dispatchError) {
        setStoreError(
          `Added ${data.store.domain}, but baseline scan dispatch failed: ${data.dispatchError}`
        );
      } else {
        setStoreNotice(
          `Added ${data.store.domain} and launched its baseline browser audit.`
        );
      }
    } catch {
      setStoreError("Network error while adding store.");
    } finally {
      setAddingStore(false);
    }
  }

  async function handleRescanStore(store: MonitoredStore) {
    setScanningStoreId(store.id);
    setStoreError(null);
    try {
      const res = await fetch(`/api/stores/${store.id}`, { method: "POST" });
      const data = await res.json();
      if (res.ok && data.scan) {
        setScans((prev) => [data.scan, ...prev]);
        if (typeof data.quota?.used24h === "number") {
        setUsedScans24h(data.quota.used24h);
      } else {
        setUsedScans24h((prev) => prev + 1);
      }
      router.push(`/report/${data.scan.id}`);
      } else {
        setStoreError(data.error || "Could not launch store rescan.");
      }
    } finally {
      setScanningStoreId(null);
    }
  }

  async function handleDeleteStore(storeId: string) {
    if (confirmDeleteId !== storeId) {
      setConfirmDeleteId(storeId);
      setTimeout(() => {
        setConfirmDeleteId((cur) => (cur === storeId ? null : cur));
      }, 4000);
      return;
    }
    const res = await fetch(`/api/stores/${storeId}`, { method: "DELETE" });
    if (res.ok) {
      setStores((prev) => prev.filter((s) => s.id !== storeId));
      setConfirmDeleteId(null);
    } else {
      setStoreError("Could not remove store. Please retry.");
    }
  }

  async function handleQuickScan(e: React.FormEvent) {
    e.preventDefault();
    if (!quickDomain.trim()) return;
    setRunningQuick(true);
    setStoreError(null);
    try {
      const res = await fetch("/api/scans", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ domain: quickDomain.trim() }),
      });
      const data = await res.json();
      if (!res.ok) {
        setStoreError(data.error || "Could not start live audit.");
        setRunningQuick(false);
        return;
      }
      if (typeof data.quota?.used24h === "number") {
        setUsedScans24h(data.quota.used24h);
      } else {
        setUsedScans24h((prev) => prev + 1);
      }
      router.push(`/report/${data.scan.id}`);
    } catch {
      setStoreError("Network error while launching audit.");
      setRunningQuick(false);
    }
  }

  async function handleUpgrade(targetTier: "starter" | "agency" | "scale") {
    setUpgradingTier(targetTier);
    setBillingMessage(null);
    try {
      const res = await fetch("/api/billing/checkout", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ planTier: targetTier }),
      });
      const data = await res.json();
      if (!res.ok) {
        setBillingMessage(data.error || "Unable to start upgrade.");
        setUpgradingTier(null);
        return;
      }
      if (
        (data.mode === "razorpay-subscription" && data.subscriptionId && data.keyId) ||
        (data.mode === "razorpay-order" && data.orderId && data.keyId)
      ) {
        const loadRazorpayScript = () =>
          new Promise<boolean>((resolve) => {
            if (typeof window === "undefined") return resolve(false);
            if ((window as unknown as { Razorpay?: unknown }).Razorpay) {
              return resolve(true);
            }
            const script = document.createElement("script");
            script.src = "https://checkout.razorpay.com/v1/checkout.js";
            script.async = true;
            script.onload = () => resolve(true);
            script.onerror = () => resolve(false);
            document.body.appendChild(script);
          });

        const loaded = await loadRazorpayScript();
        const RazorpayCtor = (
          window as unknown as {
            Razorpay?: new (opts: Record<string, unknown>) => { open: () => void };
          }
        ).Razorpay;

        if (!loaded || !RazorpayCtor) {
          setBillingMessage("Could not load Razorpay checkout. Please disable script blockers and retry.");
          return;
        }

        const modalOptions: Record<string, unknown> = {
          key: data.keyId,
          name: data.name || "PixelWarden",
          description: data.description || `PixelWarden ${PLAN_LIMITS[targetTier].name} Plan`,
          prefill: data.prefill || { email: user.email },
          theme: { color: "#0A0A0A" },
          modal: {
            ondismiss: () => setUpgradingTier(null),
          },
          handler: async (rzpResponse: {
            razorpay_order_id?: string;
            razorpay_subscription_id?: string;
            razorpay_payment_id: string;
            razorpay_signature: string;
          }) => {
            try {
              const verifyRes = await fetch("/api/billing/verify", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({
                  checkoutId: data.checkoutId,
                  ...rzpResponse,
                }),
              });
              const verifyData = await verifyRes.json();
              if (verifyRes.ok && verifyData.user) {
                setUser(verifyData.user);
                setBillingMessage(
                  `Payment verified! Workspace upgraded to ${PLAN_LIMITS[targetTier].name} ($${PLAN_LIMITS[targetTier].priceUsd}/mo · ${PLAN_LIMITS[targetTier].storeLimit} monitored stores unlocked).`
                );
              } else {
                setBillingMessage(
                  verifyData.message ||
                    verifyData.error ||
                    "Payment received — refreshing your workspace entitlement..."
                );
              }
            } catch {
              setBillingMessage(
                "Payment submitted — refresh in a few seconds if your plan hasn't updated."
              );
            } finally {
              setUpgradingTier(null);
            }
          },
        };

        if (data.mode === "razorpay-subscription") {
          modalOptions.subscription_id = data.subscriptionId;
        } else {
          modalOptions.order_id = data.orderId;
          modalOptions.amount = data.amount;
          modalOptions.currency = data.currency || "USD";
        }

        const rzp = new RazorpayCtor(modalOptions);
        rzp.open();
        return;
      }
      if (data.mode === "razorpay-live" && data.checkoutUrl) {
        window.location.href = data.checkoutUrl;
        return;
      }
      if (data.user) {
        setUser(data.user);
        setBillingMessage(
          `Workspace upgraded to ${PLAN_LIMITS[targetTier].name} ($${PLAN_LIMITS[targetTier].priceUsd}/mo · ${PLAN_LIMITS[targetTier].storeLimit} monitored stores unlocked).`
        );
      }
    } finally {
      setUpgradingTier(null);
    }
  }

  async function handleCopyShareUrl(scanId: string) {
    if (typeof window === "undefined") return;
    let shareUrl = `${window.location.origin}/report/${encodeURIComponent(scanId)}`;
    try {
      const res = await fetch(`/api/scans/${encodeURIComponent(scanId)}/share`, {
        method: "POST",
      });
      if (res.ok) {
        const data = await res.json();
        if (typeof data?.sharePath === "string" && data.sharePath.startsWith("/")) {
          shareUrl = `${window.location.origin}${data.sharePath}`;
        }
      }
    } catch {}
    navigator.clipboard?.writeText(shareUrl).catch(() => {});
    setCopiedId(scanId);
    setTimeout(() => setCopiedId(null), 2000);
  }

  return (
    <div className="min-h-screen bg-[#F3F3F1] text-[#0A0A0A]">
      {/* Jet-Black Workspace Top Bar */}
      <header className="sticky top-0 z-30 border-b border-[#E4E4E7] bg-white">
        <div className="border-b border-[#1F1F1F] bg-[#0A0A0A] text-white">
          <div className="mx-auto flex h-[68px] max-w-[1240px] items-center justify-between px-4 sm:px-6">
            <div className="flex items-center gap-5">
              <Link href="/" className="focus:outline-none">
                <BrandMark tone="light" size="sm" animated />
              </Link>
              <div className="hidden h-5 w-px bg-[#262626] sm:block" />
              <div className="hidden items-center gap-2.5 sm:flex">
                <span className="font-mono text-[10px] uppercase tracking-[0.1em] text-[#737373]">
                  PLAN
                </span>
                <span className="rounded-full bg-white px-3 py-0.5 font-mono text-[10px] font-semibold uppercase tracking-[0.06em] text-[#0A0A0A]">
                  {planInfo.name}
                </span>
                <span className="font-mono text-[11px] text-[#A3A3A3]">
                  {stores.length}/{user.store_limit} stores
                </span>
              </div>
            </div>

            <div className="flex items-center gap-3 text-[12px]">
              <Link
                href="/docs"
                className="hidden rounded-full px-3 py-1.5 font-mono uppercase tracking-[0.06em] text-[#A3A3A3] transition-colors hover:bg-[#1C1C1C] hover:text-white md:inline"
              >
                Playbook
              </Link>
              <Link
                href="/partners"
                className="hidden rounded-full px-3 py-1.5 font-mono uppercase tracking-[0.06em] text-[#A3A3A3] transition-colors hover:bg-[#1C1C1C] hover:text-white md:inline"
              >
                Partners
              </Link>
              <span className="hidden font-mono text-[12px] text-[#737373] lg:inline">
                {user.email}
              </span>
              <button
                type="button"
                onClick={handleLogout}
                className="inline-flex h-9 cursor-pointer items-center rounded-full border border-[#333333] bg-[#141414] px-4 text-[12px] font-medium text-white transition-colors hover:border-white"
              >
                Sign out
              </button>
            </div>
          </div>
        </div>

        {/* Pure White Pill Sub-Navigation Tabs */}
        <div className="bg-white">
          <div className="mx-auto flex max-w-[1240px] gap-1.5 overflow-x-auto px-4 py-2.5 sm:px-6">
            {(
              [
                ["stores", `Monitored Stores (${stores.length}/${user.store_limit})`],
                ["audits", `Recent Audits (${scans.length})`],
                ["billing", "Billing & Plan"],
                ["support", `Support (${tickets.length})`],
              ] as [TabKey, string][]
            ).map(([key, label]) => {
              const active = tab === key;
              return (
                <button
                  key={key}
                  type="button"
                  onClick={() => setTab(key)}
                  className={`cursor-pointer whitespace-nowrap rounded-full px-4 py-2 text-[13px] font-medium transition-colors ${
                    active
                      ? "bg-[#0A0A0A] text-white"
                      : "text-[#52525B] hover:bg-[#F3F3F1] hover:text-[#0A0A0A]"
                  }`}
                >
                  {label}
                </button>
              );
            })}
          </div>
        </div>
      </header>

      <main className="mx-auto max-w-[1240px] px-4 py-8 sm:px-6">
        {authMode === "local-sqlite" && (
          <div className="mb-6 flex flex-wrap items-center justify-between gap-2 rounded-2xl border border-[#E4E4E7] bg-white px-5 py-3 text-[12px] text-[#52525B]">
            <span>
              <span className="font-mono font-medium text-[#0A0A0A]">
                LOCAL PREVIEW ENGINE:
              </span>{" "}
              Dynamic SQLite + scrypt auth + local Chromium scanner active.
              Cloud Supabase Postgres, Google OAuth, Brevo, and Razorpay
              activate automatically when keys are set in{" "}
              <span className="font-mono text-[#0A0A0A]">.env.local</span>.
            </span>
          </div>
        )}

        {/* TAB 1: MONITORED STORES */}
        {tab === "stores" && (
          <div className="space-y-6">
            {/* Enterprise Command-Center KPI Strip */}
            <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-4">
              {user.store_limit === 0 ? (
                <div className="rounded-[24px] border border-[#E4E4E7] bg-white p-6">
                  <div className="font-mono text-[10px] uppercase tracking-[0.1em] text-[#737373]">
                    Daily Live Audits Left
                  </div>
                  <div className="mt-2 font-display text-[36px] font-medium leading-none tracking-[-0.03em] text-[#0A0A0A]">
                    {remainingDailyScans} / {planInfo.dailyFreeScans}
                  </div>
                  <div className="mt-2 text-[12px] text-[#737373]">
                    Rolling 24h · +1 free fix retest per issue
                  </div>
                </div>
              ) : (
                <div className="rounded-[24px] border border-[#E4E4E7] bg-white p-6">
                  <div className="font-mono text-[10px] uppercase tracking-[0.1em] text-[#737373]">
                    Monitored Store Capacity
                  </div>
                  <div className="mt-2 font-display text-[36px] font-medium leading-none tracking-[-0.03em] text-[#0A0A0A]">
                    {stores.length} / {user.store_limit}
                  </div>
                  <div className="mt-2 text-[12px] text-[#737373]">
                    {planInfo.name} tier · {planInfo.sweepCadence}
                  </div>
                </div>
              )}

              <div className="rounded-[24px] border border-[#E4E4E7] bg-white p-6">
                <div className="font-mono text-[10px] uppercase tracking-[0.1em] text-[#737373]">
                  {user.store_limit === 0 ? "Verified Clean Audits" : "Stores Passing"}
                </div>
                <div className="mt-2 flex items-baseline gap-2.5">
                  <span className="font-display text-[36px] font-medium leading-none tracking-[-0.03em] text-[#065F46]">
                    {user.store_limit === 0 ? auditPassCount : passingCount}
                  </span>
                  {fleetHealthPct !== null && (
                    <span className="rounded-full bg-[#ECFDF5] px-2 py-0.5 font-mono text-[11px] font-medium text-[#047857]">
                      {fleetHealthPct}% healthy
                    </span>
                  )}
                </div>
                <div className="mt-2 text-[12px] text-[#737373]">
                  4/4 funnel stages verified cleanly
                </div>
              </div>

              <div className="rounded-[24px] border border-[#E4E4E7] bg-white p-6">
                <div className="font-mono text-[10px] uppercase tracking-[0.1em] text-[#737373]">
                  {user.store_limit === 0 ? "Audits With Issues" : "Stores With Issues"}
                </div>
                <div className="mt-2 font-display text-[36px] font-medium leading-none tracking-[-0.03em] text-[#991B1B]">
                  {user.store_limit === 0 ? auditFailCount : failingCount}
                </div>
                <div className="mt-2 text-[12px] text-[#737373]">
                  {user.store_limit === 0
                    ? "Includes 1-click fix playbook & proof"
                    : "Deduplicated alert sent on regression"}
                </div>
              </div>

              <button
                type="button"
                onClick={() => setTab("audits")}
                className="cursor-pointer rounded-[24px] border border-[#E4E4E7] bg-white p-6 text-left transition-colors hover:border-[#0A0A0A]"
              >
                <div className="flex items-center justify-between font-mono text-[10px] uppercase tracking-[0.1em] text-[#737373]">
                  <span>Audits &amp; Fix Receipts</span>
                  <ArrowRight className="h-3.5 w-3.5 text-[#737373]" strokeWidth={1.75} />
                </div>
                <div className="mt-2 font-display text-[36px] font-medium leading-none tracking-[-0.03em] text-[#0A0A0A]">
                  {scans.length}
                </div>
                <div className="mt-2 text-[12px] text-[#737373]">
                  {verifiedReceiptsCount > 0
                    ? `${verifiedReceiptsCount} client fix receipt${verifiedReceiptsCount === 1 ? "" : "s"} verified`
                    : "View full Chromium audit history"}
                </div>
              </button>
            </div>

            {storeError && (
              <div className="rounded-2xl border border-[#FECACA] bg-[#FEF2F2] px-5 py-3.5 text-[13px] text-[#991B1B]">
                {storeError}
              </div>
            )}
            {storeNotice && (
              <div className="rounded-2xl border border-[#0A0A0A] bg-white px-5 py-3.5 text-[13px] text-[#0A0A0A]">
                {storeNotice}
              </div>
            )}

            {user.store_limit === 0 ? (
              <div className="grid grid-cols-1 gap-5 lg:grid-cols-12">
                <div className="rounded-[28px] border border-[#E4E4E7] bg-white p-7 lg:col-span-7">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="font-mono text-[10px] uppercase tracking-[0.12em] text-[#737373]">
                      INSTANT ON-DEMAND AUDIT
                    </div>
                    <span className="rounded-full border border-[#E4E4E7] bg-[#F7F7F5] px-3 py-0.5 font-mono text-[10.5px] text-[#52525B]">
                      {remainingDailyScans} of {planInfo.dailyFreeScans} free audits left (24h)
                    </span>
                  </div>
                  <h2 className="mt-2 font-display text-[22px] font-medium tracking-[-0.02em] text-[#0A0A0A]">
                    Run a live storefront telemetry scan
                  </h2>
                  <p className="mt-1.5 text-[13.5px] text-[#52525B]">
                    Launches real Chromium across Homepage, Cookie Banner, Product Page &amp;
                    /cart/add.js. Saved automatically under Recent Audits with a downloadable Proof Card.
                  </p>
                  <form
                    onSubmit={handleQuickScan}
                    className="mt-5 flex flex-col gap-2.5 sm:flex-row"
                  >
                    <input
                      type="text"
                      value={quickDomain}
                      onChange={(e) => setQuickDomain(e.target.value)}
                      placeholder="Enter any Shopify or ecommerce domain (e.g. allbirds.com)"
                      className="h-11 flex-1 rounded-full border border-[#D4D4D8] bg-white px-5 font-mono text-[13px] text-[#0A0A0A] placeholder:font-sans placeholder:text-[#A3A3A3] focus:border-[#0A0A0A] focus:outline-none"
                    />
                    <button
                      type="submit"
                      disabled={runningQuick || remainingDailyScans === 0}
                      className="inline-flex h-11 cursor-pointer items-center justify-center gap-1.5 rounded-full border border-[#0A0A0A] bg-[#0A0A0A] px-6 text-[13px] font-medium text-white transition-colors hover:bg-[#262626] disabled:cursor-not-allowed disabled:opacity-50"
                    >
                      <span>{runningQuick ? "Launching..." : "Run live audit"}</span>
                      <ArrowRight className="h-3.5 w-3.5" strokeWidth={1.75} />
                    </button>
                  </form>
                  <div className="mt-3.5 flex flex-wrap items-center gap-2 text-[12px] text-[#737373]">
                    <span>Quick fill:</span>
                    {["finexusa.com", "allbirds.com", "gymshark.com"].map((sampleDom) => (
                      <button
                        key={sampleDom}
                        type="button"
                        onClick={() => setQuickDomain(sampleDom)}
                        className="cursor-pointer rounded-full border border-[#E4E4E7] bg-[#F7F7F5] px-3 py-0.5 font-mono text-[11px] text-[#0A0A0A] transition-colors hover:border-[#0A0A0A] hover:bg-white"
                      >
                        {sampleDom}
                      </button>
                    ))}
                  </div>
                </div>

                {/* Jet-Black Rounded Agency Upgrade Card */}
                <div className="flex flex-col justify-between rounded-[28px] bg-[#0A0A0A] p-7 text-white lg:col-span-5">
                  <div>
                    <div className="flex items-center justify-between gap-2">
                      <span className="font-mono text-[10px] uppercase tracking-[0.12em] text-[#A3A3A3]">
                        AGENCY COMMAND CENTER
                      </span>
                      <span className="rounded-full border border-[#10B981]/40 bg-[#064E3B]/50 px-2.5 py-0.5 font-mono text-[10px] text-[#6EE7B7]">
                        $6.60 / STORE
                      </span>
                    </div>
                    <h2 className="mt-2.5 font-display text-[22px] font-medium tracking-[-0.02em] text-white">
                      Catch breaks &amp; send client fix receipts automatically
                    </h2>
                    <ul className="mt-3.5 space-y-2 text-[12.5px] text-[#D4D4D4]">
                      <li className="flex items-center gap-2">
                        <Check className="h-3.5 w-3.5 shrink-0 text-[#10B981]" strokeWidth={2.25} />
                        <span>Up to 15 client stores checked twice daily ($99/mo founding rate)</span>
                      </li>
                      <li className="flex items-center gap-2">
                        <Check className="h-3.5 w-3.5 shrink-0 text-[#10B981]" strokeWidth={2.25} />
                        <span>Expected GA4 &amp; Meta pixel baselines + pinned in-stock SKU</span>
                      </li>
                      <li className="flex items-center gap-2">
                        <Check className="h-3.5 w-3.5 shrink-0 text-[#10B981]" strokeWidth={2.25} />
                        <span>Shareable Before/After Verified Fix Receipts &amp; Weekly Summaries</span>
                      </li>
                    </ul>
                  </div>
                  <div className="mt-6 flex flex-col gap-2 sm:flex-row">
                    <button
                      type="button"
                      onClick={() => handleUpgrade("agency")}
                      disabled={upgradingTier === "agency"}
                      className="inline-flex h-11 flex-1 cursor-pointer items-center justify-center rounded-full border border-white bg-white px-5 text-[13px] font-semibold text-[#0A0A0A] transition-colors hover:bg-[#E5E5E5] disabled:opacity-60"
                    >
                      {upgradingTier === "agency" ? "Opening checkout..." : "Lock $99/mo Agency"}
                    </button>
                    <button
                      type="button"
                      onClick={() => setTab("billing")}
                      className="inline-flex h-11 cursor-pointer items-center justify-center rounded-full border border-[#333333] bg-transparent px-4 text-[12.5px] font-medium text-white transition-colors hover:border-white"
                    >
                      All plans
                    </button>
                  </div>
                </div>
              </div>
            ) : (
              <div className="rounded-[28px] border border-[#E4E4E7] bg-white p-7">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <h2 className="font-display text-[20px] font-medium text-[#0A0A0A]">
                      Add storefront to 24/7 monitoring
                    </h2>
                    <p className="mt-0.5 font-mono text-[11px] text-[#737373]">
                      Quota available: {user.store_limit - stores.length} of{" "}
                      {user.store_limit} slots remaining · {planInfo.sweepCadence}.
                    </p>
                  </div>
                </div>

                <form
                  onSubmit={handleAddStore}
                  className="mt-4 grid grid-cols-1 gap-3 md:grid-cols-12"
                >
                  <input
                    type="text"
                    required
                    value={newDomain}
                    onChange={(e) => setNewDomain(e.target.value)}
                    placeholder="Store domain (e.g. organifi.com)"
                    className="h-11 rounded-2xl border border-[#D4D4D8] bg-white px-4 font-mono text-[13px] text-[#0A0A0A] placeholder:font-sans placeholder:text-[#A3A3A3] focus:border-[#0A0A0A] focus:outline-none md:col-span-4"
                  />
                  <input
                    type="text"
                    value={newLabel}
                    onChange={(e) => setNewLabel(e.target.value)}
                    placeholder="Client label (optional)"
                    className="h-11 rounded-2xl border border-[#D4D4D8] bg-white px-4 text-[13px] text-[#0A0A0A] placeholder:text-[#A3A3A3] focus:border-[#0A0A0A] focus:outline-none md:col-span-3"
                  />
                  <input
                    type="email"
                    required
                    value={newAlertEmail}
                    onChange={(e) => setNewAlertEmail(e.target.value)}
                    placeholder="Alert recipient email"
                    className="h-11 rounded-2xl border border-[#D4D4D8] bg-white px-4 text-[13px] text-[#0A0A0A] placeholder:text-[#A3A3A3] focus:border-[#0A0A0A] focus:outline-none md:col-span-3"
                  />
                  <button
                    type="submit"
                    disabled={addingStore || stores.length >= user.store_limit}
                    className="inline-flex h-11 cursor-pointer items-center justify-center gap-1.5 rounded-full border border-[#0A0A0A] bg-[#0A0A0A] px-5 text-[13px] font-medium text-white transition-colors hover:bg-[#262626] disabled:cursor-not-allowed disabled:opacity-50 md:col-span-2"
                  >
                    <Plus className="h-3.5 w-3.5" strokeWidth={2} />
                    <span>{addingStore ? "Adding..." : "Add store"}</span>
                  </button>
                </form>
              </div>
            )}

            {/* Health Matrix Rounded Container */}
            <div className="overflow-hidden rounded-[28px] border border-[#E4E4E7] bg-white">
              <div className="flex flex-col justify-between gap-3 border-b border-[#E4E4E7] px-6 py-5 sm:flex-row sm:items-center">
                <div className="flex items-center gap-3">
                  <h2 className="font-display text-[18px] font-medium text-[#0A0A0A]">
                    Store Health Matrix
                  </h2>
                  {hasPendingWork && (
                    <span className="rounded-full bg-[#F3F3F1] px-3 py-0.5 font-mono text-[10.5px] uppercase tracking-[0.06em] text-[#52525B]">
                      Syncing live scan...
                    </span>
                  )}
                </div>
                <div className="flex flex-wrap items-center gap-2.5">
                  {stores.length > 0 && (
                    <>
                      <div className="inline-flex items-center rounded-full border border-[#E4E4E7] bg-[#F7F7F5] p-0.5 font-mono text-[10.5px]">
                        {(
                          [
                            ["all", `All (${stores.length})`],
                            ["fail", `Issues (${failingCount})`],
                            ["pass", `Passing (${passingCount})`],
                          ] as const
                        ).map(([k, label]) => (
                          <button
                            key={k}
                            type="button"
                            onClick={() => setStatusFilter(k)}
                            className={`cursor-pointer rounded-full px-3 py-1 transition-colors ${
                              statusFilter === k
                                ? "bg-[#0A0A0A] text-white"
                                : "text-[#52525B] hover:text-[#0A0A0A]"
                            }`}
                          >
                            {label}
                          </button>
                        ))}
                      </div>
                      <div className="relative">
                        <Search
                          className="pointer-events-none absolute left-3 top-2.5 h-3.5 w-3.5 text-[#737373]"
                          strokeWidth={1.75}
                        />
                        <input
                          type="text"
                          value={storeFilter}
                          onChange={(e) => setStoreFilter(e.target.value)}
                          placeholder="Filter stores..."
                          className="h-9 w-[170px] rounded-full border border-[#D4D4D8] bg-[#F7F7F5] pl-8 pr-3.5 text-[12px] text-[#0A0A0A] focus:border-[#0A0A0A] focus:bg-white focus:outline-none"
                        />
                      </div>
                    </>
                  )}
                  <span className="hidden rounded-full bg-[#F3F3F1] px-3 py-1 font-mono text-[10px] uppercase tracking-[0.08em] text-[#52525B] sm:inline">
                    {planInfo.sweepCadence}
                  </span>
                </div>
              </div>

              {stores.length > 0 && fleetHealthPct !== null && (
                <div className="flex items-center gap-4 border-b border-[#E4E4E7] bg-[#FAFAFA] px-6 py-2.5">
                  <span className="font-mono text-[10.5px] uppercase tracking-[0.08em] text-[#52525B]">
                    Fleet health: {passingCount}/{stores.length} clean ({fleetHealthPct}%)
                  </span>
                  <div className="h-1.5 flex-1 overflow-hidden rounded-full bg-[#E4E4E7]">
                    <div
                      className="h-full rounded-full bg-[#10B981] transition-all duration-300"
                      style={{ width: `${fleetHealthPct}%` }}
                    />
                  </div>
                </div>
              )}

              {stores.length === 0 ? (
                user.store_limit > 0 ? (
                  <div className="p-7">
                    <div className="grid grid-cols-1 gap-4 md:grid-cols-3">
                      {[
                        {
                          step: "01",
                          title: "Add your first client store",
                          desc: "Enter any public Shopify, WooCommerce, or custom domain above — zero theme scripts required.",
                        },
                        {
                          step: "02",
                          title: "Lock expected GA4 & Meta IDs",
                          desc: "PixelWarden captures your baseline pixel IDs and lets you pin an in-stock SKU for deterministic cart checks.",
                        },
                        {
                          step: "03",
                          title: "Send Verified Fix Receipts",
                          desc: "When a deploy breaks tracking, fix it, click Retest, and forward the dated Before/After receipt to your client.",
                        },
                      ].map((item) => (
                        <div
                          key={item.step}
                          className="rounded-2xl border border-[#E4E4E7] bg-[#FAFAFA] p-5"
                        >
                          <div className="font-mono text-[11px] font-semibold text-[#737373]">
                            STEP {item.step}
                          </div>
                          <div className="mt-1.5 font-display text-[15px] font-medium text-[#0A0A0A]">
                            {item.title}
                          </div>
                          <p className="mt-1 text-[12.5px] leading-relaxed text-[#52525B]">
                            {item.desc}
                          </p>
                        </div>
                      ))}
                    </div>
                  </div>
                ) : (
                  <div className="p-6 sm:p-7">
                    <div className="mb-4 flex flex-wrap items-center justify-between gap-2">
                      <div>
                        <span className="inline-flex items-center rounded-full border border-[#FDE68A] bg-[#FFFBEB] px-2.5 py-0.5 font-mono text-[10px] font-medium uppercase tracking-[0.08em] text-[#92400E]">
                          Illustrative Agency Workspace Preview
                        </span>
                        <p className="mt-1.5 text-[13px] text-[#52525B]">
                          Here is what your multi-store monitoring matrix looks like once Starter ($49), Agency ($99), or Scale ($299) is active:
                        </p>
                      </div>
                      <button
                        type="button"
                        onClick={() => setTab("billing")}
                        className="inline-flex h-9 cursor-pointer items-center gap-1.5 rounded-full border border-[#0A0A0A] bg-[#0A0A0A] px-4 text-[12px] font-medium text-white transition-colors hover:bg-[#262626]"
                      >
                        <span>Unlock live monitoring</span>
                        <ArrowRight className="h-3.5 w-3.5" strokeWidth={1.75} />
                      </button>
                    </div>

                    <div className="overflow-x-auto rounded-2xl border border-[#E4E4E7]">
                      <table className="w-full min-w-[720px] border-collapse text-left text-[12.5px]">
                        <thead>
                          <tr className="border-b border-[#E4E4E7] bg-[#F7F7F5] font-mono text-[10px] uppercase tracking-[0.08em] text-[#737373]">
                            <th className="px-5 py-3 font-medium">Sample Client Store</th>
                            <th className="px-4 py-3 font-medium">Verdict</th>
                            <th className="px-4 py-3 font-medium">Expected Baseline</th>
                            <th className="px-4 py-3 font-medium">Cadence</th>
                            <th className="px-5 py-3 text-right font-medium">Client Proof</th>
                          </tr>
                        </thead>
                        <tbody className="divide-y divide-[#E4E4E7] bg-white">
                          <tr>
                            <td className="px-5 py-3.5">
                              <div className="font-medium text-[#0A0A0A]">Wellness DTC</div>
                              <div className="font-mono text-[11px] text-[#737373]">
                                wellness-dtc.myshopify.com
                              </div>
                            </td>
                            <td className="px-4 py-3.5">
                              <span className="rounded-full border border-[#FECACA] bg-[#FEF2F2] px-2.5 py-0.5 font-mono text-[10.5px] font-medium text-[#991B1B]">
                                FAIL · 2x Meta ATC
                              </span>
                            </td>
                            <td className="px-4 py-3.5 font-mono text-[11px] text-[#52525B]">
                              G-84KL29PQ · Meta 4920...
                            </td>
                            <td className="px-4 py-3.5 font-mono text-[11px] text-[#737373]">
                              Every 12h · Alert sent
                            </td>
                            <td className="px-5 py-3.5 text-right">
                              <Link
                                href="/report/sample-meta-dup"
                                className="inline-flex rounded-full border border-[#D4D4D8] px-3 py-1 text-[11.5px] font-medium text-[#0A0A0A] hover:border-[#0A0A0A]"
                              >
                                View demo trace
                              </Link>
                            </td>
                          </tr>
                          <tr>
                            <td className="px-5 py-3.5">
                              <div className="font-medium text-[#0A0A0A]">Roast Collective</div>
                              <div className="font-mono text-[11px] text-[#737373]">
                                roast-collective.com
                              </div>
                            </td>
                            <td className="px-4 py-3.5">
                              <span className="rounded-full border border-[#A7F3D0] bg-[#ECFDF5] px-2.5 py-0.5 font-mono text-[10.5px] font-medium text-[#065F46]">
                                VERIFIED RESOLVED
                              </span>
                            </td>
                            <td className="px-4 py-3.5 font-mono text-[11px] text-[#52525B]">
                              G-91AB44TY · CMP accepted
                            </td>
                            <td className="px-4 py-3.5 font-mono text-[11px] text-[#737373]">
                              Every 12h · Next in 4h
                            </td>
                            <td className="px-5 py-3.5 text-right">
                              <span className="font-mono text-[11px] text-[#047857]">
                                Before/After Receipt Ready
                              </span>
                            </td>
                          </tr>
                          <tr>
                            <td className="px-5 py-3.5">
                              <div className="font-medium text-[#0A0A0A]">Studio Nordic</div>
                              <div className="font-mono text-[11px] text-[#737373]">
                                studio-nordic.co
                              </div>
                            </td>
                            <td className="px-4 py-3.5">
                              <span className="rounded-full border border-[#A7F3D0] bg-[#ECFDF5] px-2.5 py-0.5 font-mono text-[10.5px] font-medium text-[#065F46]">
                                PASS · 4/4 STAGES
                              </span>
                            </td>
                            <td className="px-4 py-3.5 font-mono text-[11px] text-[#52525B]">
                              G-52MN88XC · Meta 8812...
                            </td>
                            <td className="px-4 py-3.5 font-mono text-[11px] text-[#737373]">
                              7d: 14/14 clean (100%)
                            </td>
                            <td className="px-5 py-3.5 text-right">
                              <span className="font-mono text-[11px] text-[#52525B]">
                                Weekly Summary Ready
                              </span>
                            </td>
                          </tr>
                        </tbody>
                      </table>
                    </div>
                  </div>
                )
              ) : filteredStores.length === 0 ? (
                <div className="px-6 py-10 text-center text-[13px] text-[#737373]">
                  No stores match &ldquo;{storeFilter}&rdquo;.
                </div>
              ) : (
                <div className="overflow-x-auto">
                  <table className="w-full min-w-[820px] border-collapse text-left text-[13px]">
                    <thead>
                      <tr className="border-b border-[#E4E4E7] bg-[#F7F7F5] font-mono text-[10px] uppercase tracking-[0.08em] text-[#737373]">
                        <th className="px-6 py-3.5 font-medium">Store / Client</th>
                        <th className="px-4 py-3.5 font-medium">Status</th>
                        <th className="px-4 py-3.5 font-medium">Critical Issues</th>
                        <th className="px-4 py-3.5 font-medium">Email Alerts</th>
                        <th className="px-4 py-3.5 font-medium">Last &amp; Next Check</th>
                        <th className="px-6 py-3.5 text-right font-medium">Actions</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-[#E4E4E7]">
                      {filteredStores.map((s) => (
                        <React.Fragment key={s.id}>
                          <tr className="transition-colors hover:bg-[#FAFAFA]">
                            <td className="px-6 py-4">
                              <div className="font-medium text-[#0A0A0A]">{s.label}</div>
                              <div className="font-mono text-[12px] text-[#737373]">
                                {s.domain}
                              </div>
                              {(s.expected_ga4_ids?.length > 0 ||
                                s.expected_meta_ids?.length > 0 ||
                                s.pinned_product_url) && (
                                <div className="mt-1 flex flex-wrap gap-1.5 font-mono text-[10px] text-[#52525B]">
                                  {s.expected_ga4_ids?.length > 0 && (
                                    <span className="rounded-md bg-[#F3F3F1] px-1.5 py-0.5">
                                      GA4: {s.expected_ga4_ids[0]}
                                      {s.expected_ga4_ids.length > 1 ? ` +${s.expected_ga4_ids.length - 1}` : ""}
                                    </span>
                                  )}
                                  {s.expected_meta_ids?.length > 0 && (
                                    <span className="rounded-md bg-[#F3F3F1] px-1.5 py-0.5">
                                      Meta: {s.expected_meta_ids[0]}
                                      {s.expected_meta_ids.length > 1 ? ` +${s.expected_meta_ids.length - 1}` : ""}
                                    </span>
                                  )}
                                  {s.pinned_product_url && (
                                    <span className="rounded-md bg-[#ECFDF5] px-1.5 py-0.5 text-[#065F46]">
                                      SKU pinned
                                    </span>
                                  )}
                                </div>
                              )}
                            </td>
                            <td className="px-4 py-4">
                              {s.last_status === "pass" && (
                                <span className="inline-flex rounded-full border border-[#A7F3D0] bg-[#ECFDF5] px-2.5 py-0.5 font-mono text-[10px] font-medium text-[#065F46]">
                                  PASS
                                </span>
                              )}
                              {s.last_status === "fail" && (
                                <span className="inline-flex rounded-full border border-[#FECACA] bg-[#FEF2F2] px-2.5 py-0.5 font-mono text-[10px] font-medium text-[#991B1B]">
                                  FAIL
                                </span>
                              )}
                              {s.last_status === "warn" && (
                                <span className="inline-flex rounded-full border border-[#FDE68A] bg-[#FFFBEB] px-2.5 py-0.5 font-mono text-[10px] font-medium text-[#92400E]">
                                  PARTIAL
                                </span>
                              )}
                              {s.last_status === "pending" && (
                                <span className="inline-flex rounded-full border border-[#D4D4D8] bg-[#F3F3F1] px-2.5 py-0.5 font-mono text-[10px] font-medium text-[#52525B]">
                                  PENDING
                                </span>
                              )}
                            </td>
                            <td className="px-4 py-4 font-mono text-[#0A0A0A]">
                              {s.last_bug_count}
                            </td>
                            <td className="px-4 py-4">
                              <div className="flex items-center gap-2">
                                <button
                                  type="button"
                                  disabled={togglingAlertId === s.id}
                                  onClick={() => handleToggleAlerts(s)}
                                  title={
                                    s.alerts_enabled
                                      ? "Pause alerts for this store"
                                      : "Enable alerts for this store"
                                  }
                                  className={`inline-flex h-6 cursor-pointer items-center gap-1 rounded-full border px-2.5 font-mono text-[10px] font-medium uppercase transition-colors ${
                                    s.alerts_enabled
                                      ? "border-[#0A0A0A] bg-[#0A0A0A] text-white"
                                      : "border-[#E4E4E7] bg-[#F7F7F5] text-[#737373]"
                                  }`}
                                >
                                  {s.alerts_enabled ? (
                                    <>
                                      <Bell className="h-3 w-3" strokeWidth={1.75} />
                                      <span>ON</span>
                                    </>
                                  ) : (
                                    <>
                                      <BellOff className="h-3 w-3" strokeWidth={1.75} />
                                      <span>PAUSED</span>
                                    </>
                                  )}
                                </button>
                                <span className="max-w-[150px] truncate font-mono text-[11px] text-[#52525B]">
                                  {s.alert_email}
                                </span>
                              </div>
                            </td>
                            <td className="px-4 py-4 text-[12px]">
                              {(() => {
                                const sched = formatNextCheckStatus(
                                  s.last_scanned_at,
                                  planInfo.sweepIntervalHours
                                );
                                return (
                                  <>
                                    <div className="text-[#0A0A0A]">
                                      {s.last_scanned_at
                                        ? formatUtcShort(s.last_scanned_at)
                                        : "Baseline running"}
                                    </div>
                                    <div className="mt-0.5 flex items-center gap-1.5 font-mono text-[10.5px]">
                                      {sched.overdue ? (
                                        <span className="rounded-full border border-[#FDE68A] bg-[#FFFBEB] px-2 py-0.5 font-semibold text-[#92400E]">
                                          OVERDUE · {sched.label}
                                        </span>
                                      ) : (
                                        <span className="text-[#737373]">{sched.label}</span>
                                      )}
                                    </div>
                                  </>
                                );
                              })()}
                            </td>
                            <td className="px-6 py-4">
                              <div className="flex items-center justify-end gap-1.5">
                                <button
                                  type="button"
                                  onClick={() => handleRescanStore(s)}
                                  disabled={scanningStoreId === s.id}
                                  className="inline-flex h-8 cursor-pointer items-center gap-1 rounded-full border border-[#D4D4D8] bg-white px-3 text-[12px] font-medium text-[#0A0A0A] transition-colors hover:border-[#0A0A0A] disabled:opacity-50"
                                >
                                  <RefreshCw
                                    className={`h-3 w-3 ${
                                      scanningStoreId === s.id ? "animate-spin" : ""
                                    }`}
                                    strokeWidth={1.75}
                                  />
                                  <span>Scan</span>
                                </button>
                                <button
                                  type="button"
                                  onClick={() => handleOpenBaselineEditor(s)}
                                  title="Configure expected GA4/Meta IDs & pinned product URL"
                                  className={`inline-flex h-8 cursor-pointer items-center gap-1 rounded-full border px-3 text-[12px] font-medium transition-colors ${
                                    editingBaselineId === s.id
                                      ? "border-[#0A0A0A] bg-[#0A0A0A] text-white"
                                      : "border-[#D4D4D8] bg-white text-[#0A0A0A] hover:border-[#0A0A0A]"
                                  }`}
                                >
                                  <SlidersHorizontal className="h-3 w-3" strokeWidth={1.75} />
                                  <span>Baseline</span>
                                </button>
                                <button
                                  type="button"
                                  onClick={() => handleOpenHistory(s)}
                                  title="7-day history & weekly client health summary"
                                  className={`inline-flex h-8 cursor-pointer items-center gap-1 rounded-full border px-3 text-[12px] font-medium transition-colors ${
                                    historyStoreId === s.id
                                      ? "border-[#0A0A0A] bg-[#0A0A0A] text-white"
                                      : "border-[#D4D4D8] bg-white text-[#0A0A0A] hover:border-[#0A0A0A]"
                                  }`}
                                >
                                  <FileText className="h-3 w-3" strokeWidth={1.75} />
                                  <span>Summary</span>
                                </button>
                                <button
                                  type="button"
                                  onClick={() => handleOpenReconciliation(s)}
                                  title="Live Purchase Order-vs-Pixel reconciliation setup & telemetry"
                                  className={`inline-flex h-8 cursor-pointer items-center gap-1 rounded-full border px-3 text-[12px] font-medium transition-colors ${
                                    reconStoreId === s.id
                                      ? "border-[#0A0A0A] bg-[#0A0A0A] text-white"
                                      : "border-[#D4D4D8] bg-white text-[#0A0A0A] hover:border-[#0A0A0A]"
                                  }`}
                                >
                                  <Activity className="h-3 w-3" strokeWidth={1.75} />
                                  <span>Orders</span>
                                </button>
                                {s.last_scan_id && (
                                  <>
                                    <Link
                                      href={`/report/${s.last_scan_id}`}
                                      className="inline-flex h-8 items-center gap-1 rounded-full border border-[#D4D4D8] bg-white px-3 text-[12px] font-medium text-[#0A0A0A] transition-colors hover:border-[#0A0A0A]"
                                    >
                                      <ExternalLink className="h-3 w-3" strokeWidth={1.75} />
                                      <span>Report</span>
                                    </Link>
                                    <button
                                      type="button"
                                      onClick={() => handleCopyShareUrl(s.last_scan_id!)}
                                      title="Copy shareable client link"
                                      className="inline-flex h-8 w-8 cursor-pointer items-center justify-center rounded-full border border-[#D4D4D8] bg-white text-[#52525B] transition-colors hover:border-[#0A0A0A] hover:text-[#0A0A0A]"
                                    >
                                      {copiedId === s.last_scan_id ? (
                                        <Check className="h-3.5 w-3.5 text-[#0A0A0A]" />
                                      ) : (
                                        <Copy className="h-3.5 w-3.5" />
                                      )}
                                    </button>
                                  </>
                                )}
                                <button
                                  type="button"
                                  onClick={() => handleDeleteStore(s.id)}
                                  title={
                                    confirmDeleteId === s.id
                                      ? "Click again to confirm removal"
                                      : "Remove store"
                                  }
                                  className={`inline-flex h-8 cursor-pointer items-center justify-center rounded-full border transition-colors ${
                                    confirmDeleteId === s.id
                                      ? "border-[#DC2626] bg-[#FEF2F2] px-3 text-[11px] font-medium text-[#991B1B]"
                                      : "w-8 border-[#E4E4E7] bg-white text-[#737373] hover:border-[#FECACA] hover:text-[#991B1B]"
                                  }`}
                                >
                                  {confirmDeleteId === s.id ? (
                                    <span>Confirm?</span>
                                  ) : (
                                    <Trash2 className="h-3.5 w-3.5" strokeWidth={1.75} />
                                  )}
                                </button>
                              </div>
                            </td>
                          </tr>

                          {/* INLINE STORE EXPECTED BASELINE & PINNED PRODUCT URL EDITOR */}
                          {editingBaselineId === s.id && (
                            <tr className="bg-[#FAFAFA]">
                              <td colSpan={6} className="px-6 py-5">
                                <div className="rounded-2xl border border-[#E4E4E7] bg-white p-5">
                                  <div className="flex flex-wrap items-center justify-between gap-2">
                                    <div>
                                      <h3 className="text-[14px] font-semibold text-[#0A0A0A]">
                                        Expected Pixel Baseline &amp; Pinned Test SKU — {s.domain}
                                      </h3>
                                      <p className="mt-0.5 text-[12px] text-[#52525B]">
                                        PixelWarden alerts immediately if an expected GA4 or Meta ID
                                        disappears, and tests your pinned in-stock product URL first.
                                      </p>
                                    </div>
                                    <button
                                      type="button"
                                      onClick={() => setEditingBaselineId(null)}
                                      className="cursor-pointer font-mono text-[11px] text-[#737373] hover:text-[#0A0A0A]"
                                    >
                                      Close
                                    </button>
                                  </div>
                                  <div className="mt-4 grid grid-cols-1 gap-3 md:grid-cols-3">
                                    <div>
                                      <label className="block font-mono text-[10px] uppercase tracking-[0.08em] text-[#52525B]">
                                        Expected GA4 IDs (comma-separated)
                                      </label>
                                      <input
                                        type="text"
                                        value={baseGa4Input}
                                        onChange={(e) => setBaseGa4Input(e.target.value)}
                                        placeholder="G-XXXXXXXXXX"
                                        className="mt-1.5 h-10 w-full rounded-xl border border-[#D4D4D8] px-3.5 font-mono text-[12px] text-[#0A0A0A] focus:border-[#0A0A0A] focus:outline-none"
                                      />
                                    </div>
                                    <div>
                                      <label className="block font-mono text-[10px] uppercase tracking-[0.08em] text-[#52525B]">
                                        Expected Meta Pixel IDs
                                      </label>
                                      <input
                                        type="text"
                                        value={baseMetaInput}
                                        onChange={(e) => setBaseMetaInput(e.target.value)}
                                        placeholder="1699638443689795"
                                        className="mt-1.5 h-10 w-full rounded-xl border border-[#D4D4D8] px-3.5 font-mono text-[12px] text-[#0A0A0A] focus:border-[#0A0A0A] focus:outline-none"
                                      />
                                    </div>
                                    <div>
                                      <label className="block font-mono text-[10px] uppercase tracking-[0.08em] text-[#52525B]">
                                        Pinned In-Stock Product URL
                                      </label>
                                      <input
                                        type="text"
                                        value={basePinnedInput}
                                        onChange={(e) => setBasePinnedInput(e.target.value)}
                                        placeholder={`https://${s.domain}/products/bestseller`}
                                        className="mt-1.5 h-10 w-full rounded-xl border border-[#D4D4D8] px-3.5 font-mono text-[12px] text-[#0A0A0A] focus:border-[#0A0A0A] focus:outline-none"
                                      />
                                    </div>
                                  </div>
                                  <div className="mt-4 flex justify-end gap-2">
                                    <button
                                      type="button"
                                      disabled={savingBaseline}
                                      onClick={() => handleSaveBaseline(s.id)}
                                      className="inline-flex h-9 cursor-pointer items-center rounded-full bg-[#0A0A0A] px-5 text-[12px] font-medium text-white hover:bg-[#262626] disabled:opacity-50"
                                    >
                                      {savingBaseline ? "Saving..." : "Save baseline"}
                                    </button>
                                  </div>
                                </div>
                              </td>
                            </tr>
                          )}

                          {/* INLINE 7-DAY REGRESSION HISTORY & WEEKLY CLIENT HEALTH SUMMARY */}
                          {historyStoreId === s.id && (
                            <tr className="bg-[#FAFAFA]">
                              <td colSpan={6} className="px-6 py-5">
                                <div className="rounded-2xl border border-[#E4E4E7] bg-white p-5">
                                  <div className="flex flex-wrap items-center justify-between gap-2">
                                    <div>
                                      <h3 className="text-[14px] font-semibold text-[#0A0A0A]">
                                        7-Day Regression History &amp; Client Health Summary — {s.label}
                                      </h3>
                                      <p className="mt-0.5 text-[12px] text-[#52525B]">
                                        Track when tracking issues first appeared, when they were resolved,
                                        and share a weekly all-clear summary with your client.
                                      </p>
                                    </div>
                                    <button
                                      type="button"
                                      onClick={() => setHistoryStoreId(null)}
                                      className="cursor-pointer font-mono text-[11px] text-[#737373] hover:text-[#0A0A0A]"
                                    >
                                      Close
                                    </button>
                                  </div>

                                  {loadingHistory ? (
                                    <div className="py-6 text-[12.5px] text-[#737373]">
                                      Loading store telemetry history...
                                    </div>
                                  ) : historyData ? (
                                    <div className="mt-4 space-y-5">
                                      <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
                                        <div className="rounded-xl border border-[#E4E4E7] bg-[#FAFAFA] p-3.5">
                                          <div className="font-mono text-[10px] uppercase text-[#737373]">
                                            Checks (7d)
                                          </div>
                                          <div className="mt-1 font-display text-[22px] font-medium text-[#0A0A0A]">
                                            {historyData.metrics7d.totalChecks}
                                          </div>
                                        </div>
                                        <div className="rounded-xl border border-[#E4E4E7] bg-[#FAFAFA] p-3.5">
                                          <div className="font-mono text-[10px] uppercase text-[#737373]">
                                            Verified Clean Rate
                                          </div>
                                          <div className="mt-1 font-display text-[22px] font-medium text-[#065F46]">
                                            {historyData.metrics7d.cleanRatePct}%
                                          </div>
                                        </div>
                                        <div className="rounded-xl border border-[#E4E4E7] bg-[#FAFAFA] p-3.5">
                                          <div className="font-mono text-[10px] uppercase text-[#737373]">
                                            Critical Failures (7d)
                                          </div>
                                          <div className="mt-1 font-display text-[22px] font-medium text-[#991B1B]">
                                            {historyData.metrics7d.criticalFailures}
                                          </div>
                                        </div>
                                        <div className="rounded-xl border border-[#E4E4E7] bg-[#FAFAFA] p-3.5">
                                          <div className="font-mono text-[10px] uppercase text-[#737373]">
                                            Incidents Tracked
                                          </div>
                                          <div className="mt-1 font-display text-[22px] font-medium text-[#0A0A0A]">
                                            {historyData.incidents.length}
                                          </div>
                                        </div>
                                      </div>

                                      {historyData.incidents.length > 0 && (
                                        <div>
                                          <div className="font-mono text-[10.5px] uppercase tracking-[0.08em] text-[#52525B]">
                                            Incident Timeline
                                          </div>
                                          <div className="mt-2 space-y-2">
                                            {historyData.incidents.slice(0, 6).map((inc, idx) => (
                                              <div
                                                key={`${inc.code}-${inc.pixelId || idx}`}
                                                className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-[#E4E4E7] px-3.5 py-2.5 text-[12px]"
                                              >
                                                <div className="flex flex-wrap items-center gap-2">
                                                  <span
                                                    className={`rounded-full px-2 py-0.5 font-mono text-[10px] font-semibold uppercase ${
                                                      inc.status === "resolved"
                                                        ? "bg-[#ECFDF5] text-[#065F46]"
                                                        : "bg-[#FEF2F2] text-[#991B1B]"
                                                    }`}
                                                  >
                                                    {inc.status}
                                                  </span>
                                                  <span className="font-mono font-medium text-[#0A0A0A]">
                                                    {inc.code}
                                                  </span>
                                                  {inc.pixelId && (
                                                    <span className="font-mono text-[11px] text-[#737373]">
                                                      ({inc.pixelId})
                                                    </span>
                                                  )}
                                                </div>
                                                <div className="flex items-center gap-3 font-mono text-[11px] text-[#737373]">
                                                  <span>
                                                    First seen{" "}
                                                    {new Date(inc.firstSeenAt).toLocaleDateString("en-US", {
                                                      month: "short",
                                                      day: "numeric",
                                                    })}
                                                  </span>
                                                  {inc.resolvedAt && (
                                                    <span className="text-[#065F46]">
                                                      Resolved{" "}
                                                      {new Date(inc.resolvedAt).toLocaleDateString("en-US", {
                                                        month: "short",
                                                        day: "numeric",
                                                      })}
                                                    </span>
                                                  )}
                                                  <Link
                                                    href={`/report/${inc.scanId}`}
                                                    className="text-[#0A0A0A] underline underline-offset-2"
                                                  >
                                                    Inspect
                                                  </Link>
                                                </div>
                                              </div>
                                            ))}
                                          </div>
                                        </div>
                                      )}

                                      <div className="rounded-2xl border border-[#222222] bg-[#0A0A0A] p-4 text-white">
                                        <div className="flex flex-wrap items-center justify-between gap-2">
                                          <span className="font-mono text-[10.5px] uppercase tracking-[0.08em] text-[#10B981]">
                                            Client-Ready Weekly Health Summary (Slack / Email)
                                          </span>
                                          <button
                                            type="button"
                                            onClick={() =>
                                              handleCopyWeeklySummary(
                                                s.id,
                                                historyData.weeklySummaryText
                                              )
                                            }
                                            className="inline-flex h-8 cursor-pointer items-center gap-1.5 rounded-full bg-white px-3.5 text-[11.5px] font-semibold text-[#0A0A0A] hover:bg-[#E5E5E5]"
                                          >
                                            {copiedSummaryId === s.id ? (
                                              <>
                                                <Check className="h-3.5 w-3.5 text-[#059669]" />
                                                <span>Copied for client</span>
                                              </>
                                            ) : (
                                              <>
                                                <Copy className="h-3.5 w-3.5" />
                                                <span>Copy weekly summary</span>
                                              </>
                                            )}
                                          </button>
                                        </div>
                                        <pre className="mt-3 overflow-x-auto whitespace-pre-wrap font-mono text-[11.5px] leading-relaxed text-[#D4D4D4]">
                                          {historyData.weeklySummaryText}
                                        </pre>
                                      </div>
                                    </div>
                                  ) : (
                                    <div className="py-4 text-[12.5px] text-[#737373]">
                                      Could not load history for this store.
                                    </div>
                                  )}
                                </div>
                              </td>
                            </tr>
                          )}

                          {/* INLINE LIVE PURCHASE ORDER VS PIXEL RECONCILIATION DRAWER */}
                          {reconStoreId === s.id && (
                            <tr className="bg-[#FAFAFA]">
                              <td colSpan={6} className="px-6 py-5">
                                <div className="rounded-2xl border border-[#E4E4E7] bg-white p-5">
                                  <div className="flex flex-wrap items-center justify-between gap-2">
                                    <div>
                                      <h3 className="text-[14px] font-semibold text-[#0A0A0A]">
                                        Live Purchase Order vs. Pixel Match (7d) — {s.label}
                                      </h3>
                                      <p className="mt-0.5 text-[12px] text-[#52525B]">
                                        Compare server Shopify orders against browser Checkout Sandbox Purchase fires with zero shopper PII.
                                      </p>
                                    </div>
                                    <button
                                      type="button"
                                      onClick={() => setReconStoreId(null)}
                                      className="cursor-pointer font-mono text-[11px] text-[#737373] hover:text-[#0A0A0A]"
                                    >
                                      Close
                                    </button>
                                  </div>

                                  {loadingRecon ? (
                                    <div className="py-6 text-[12.5px] text-[#737373]">
                                      Loading purchase telemetry...
                                    </div>
                                  ) : reconData ? (
                                    <div className="mt-4 space-y-5">
                                      {!reconData.tableReady && (
                                        <div className="rounded-xl border border-[#FDE68A] bg-[#FFFBEB] px-4 py-3 text-[12px] text-[#92400E]">
                                          Cloud database migration pending: run the{" "}
                                          <span className="font-mono font-semibold">telemetry_events</span>{" "}
                                          block from <span className="font-mono">supabase/schema.sql</span> to activate live purchase storage.
                                        </div>
                                      )}

                                      <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
                                        <div className="rounded-xl border border-[#E4E4E7] bg-[#FAFAFA] p-3.5">
                                          <div className="font-mono text-[10px] uppercase text-[#737373]">
                                            Shopify Orders (7d)
                                          </div>
                                          <div className="mt-1 font-display text-[22px] font-medium text-[#0A0A0A]">
                                            {reconData.shopifyOrdersCount}
                                          </div>
                                        </div>
                                        <div className="rounded-xl border border-[#E4E4E7] bg-[#FAFAFA] p-3.5">
                                          <div className="font-mono text-[10px] uppercase text-[#737373]">
                                            Checkout Pixel Fires
                                          </div>
                                          <div className="mt-1 font-display text-[22px] font-medium text-[#0A0A0A]">
                                            {reconData.checkoutPixelsCount}
                                          </div>
                                        </div>
                                        <div className="rounded-xl border border-[#E4E4E7] bg-[#FAFAFA] p-3.5">
                                          <div className="font-mono text-[10px] uppercase text-[#737373]">
                                            Order Match Rate
                                          </div>
                                          <div className="mt-1 font-display text-[22px] font-medium text-[#065F46]">
                                            {reconData.matchRatePct !== null ? `${reconData.matchRatePct}%` : "Awaiting data"}
                                          </div>
                                        </div>
                                        <div className="rounded-xl border border-[#E4E4E7] bg-[#FAFAFA] p-3.5">
                                          <div className="font-mono text-[10px] uppercase text-[#737373]">
                                            Meta CAPI Dedup IDs
                                          </div>
                                          <div className="mt-1 font-display text-[22px] font-medium text-[#0A0A0A]">
                                            {reconData.metaEventIdPairedCount}/{reconData.checkoutPixelsCount}
                                          </div>
                                        </div>
                                      </div>

                                      {reconData.recentOrders.length > 0 && (
                                        <div className="overflow-x-auto rounded-xl border border-[#E4E4E7]">
                                          <table className="w-full min-w-[600px] border-collapse text-left font-mono text-[11.5px]">
                                            <thead>
                                              <tr className="border-b border-[#E4E4E7] bg-[#F7F7F5] text-[10px] uppercase text-[#737373]">
                                                <th className="px-4 py-2.5">Order Ref</th>
                                                <th className="px-3 py-2.5">Total</th>
                                                <th className="px-3 py-2.5">Shopify Order</th>
                                                <th className="px-3 py-2.5">Checkout Pixel</th>
                                                <th className="px-4 py-2.5">CAPI event_id</th>
                                              </tr>
                                            </thead>
                                            <tbody className="divide-y divide-[#E4E4E7]">
                                              {reconData.recentOrders.map((row) => (
                                                <tr key={row.orderRef}>
                                                  <td className="px-4 py-2 text-[#0A0A0A]">#{row.orderRef}</td>
                                                  <td className="px-3 py-2 text-[#52525B]">
                                                    {row.valueAmount.toFixed(2)} {row.currency}
                                                  </td>
                                                  <td className="px-3 py-2">
                                                    {row.shopifyOrderSeen ? (
                                                      <span className="text-[#065F46]">Verified</span>
                                                    ) : (
                                                      <span className="text-[#737373]">—</span>
                                                    )}
                                                  </td>
                                                  <td className="px-3 py-2">
                                                    {row.checkoutPixelSeen ? (
                                                      <span className="text-[#065F46]">Fired</span>
                                                    ) : (
                                                      <span className="text-[#991B1B]">Missing</span>
                                                    )}
                                                  </td>
                                                  <td className="px-4 py-2">
                                                    {row.hasMetaEventId ? (
                                                      <span className="text-[#065F46]">Matched (Browser + CAPI)</span>
                                                    ) : row.metaBrowserEventId ? (
                                                      <span className="text-[#B45309]">Browser ID only (CAPI unverified)</span>
                                                    ) : (
                                                      <span className="text-[#737373]">Not verified</span>
                                                    )}
                                                  </td>
                                                </tr>
                                              ))}
                                            </tbody>
                                          </table>
                                        </div>
                                      )}

                                      <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
                                        <div className="rounded-2xl border border-[#222222] bg-[#0A0A0A] p-4 text-white">
                                          <div className="flex items-center justify-between gap-2">
                                            <span className="font-mono text-[10px] uppercase tracking-[0.08em] text-[#10B981]">
                                              Step 1 · Shopify Order Creation Webhook (orders/create)
                                            </span>
                                            <button
                                              type="button"
                                              onClick={() =>
                                                handleCopyReconSnippet(`wh_${s.id}`, reconData.webhookUrl)
                                              }
                                              className="inline-flex h-7 cursor-pointer items-center gap-1 rounded-full bg-white px-3 text-[11px] font-semibold text-[#0A0A0A] hover:bg-[#E5E5E5]"
                                            >
                                              {copiedReconKey === `wh_${s.id}` ? "Copied" : "Copy URL"}
                                            </button>
                                          </div>
                                          <p className="mt-1.5 text-[11.5px] text-[#A3A3A3]">
                                            Paste in Shopify Admin → Settings → Notifications → Webhooks (Format: JSON). Only numeric order ID + total are stored.
                                          </p>
                                          <div className="mt-2.5 overflow-x-auto rounded-xl bg-[#141414] px-3 py-2 font-mono text-[11px] text-[#E5E5E5]">
                                            {reconData.webhookUrl}
                                          </div>
                                        </div>

                                        <div className="rounded-2xl border border-[#222222] bg-[#0A0A0A] p-4 text-white">
                                          <div className="flex items-center justify-between gap-2">
                                            <span className="font-mono text-[10px] uppercase tracking-[0.08em] text-[#10B981]">
                                              Step 2 · Customer Events Custom Pixel (checkout_completed)
                                            </span>
                                            <button
                                              type="button"
                                              onClick={() =>
                                                handleCopyReconSnippet(
                                                  `px_${s.id}`,
                                                  reconData.customPixelSnippet
                                                )
                                              }
                                              className="inline-flex h-7 cursor-pointer items-center gap-1 rounded-full bg-white px-3 text-[11px] font-semibold text-[#0A0A0A] hover:bg-[#E5E5E5]"
                                            >
                                              {copiedReconKey === `px_${s.id}` ? "Copied" : "Copy Pixel JS"}
                                            </button>
                                          </div>
                                          <pre className="mt-2.5 max-h-36 overflow-auto rounded-xl bg-[#141414] p-3 font-mono text-[10.5px] leading-relaxed text-[#D4D4D4]">
                                            {reconData.customPixelSnippet}
                                          </pre>
                                        </div>
                                      </div>
                                    </div>
                                  ) : (
                                    <div className="py-4 text-[12.5px] text-[#737373]">
                                      Could not load purchase reconciliation for this store.
                                    </div>
                                  )}
                                </div>
                              </td>
                            </tr>
                          )}
                        </React.Fragment>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </div>
          </div>
        )}

        {/* TAB 2: RECENT AUDITS */}
        {tab === "audits" && (
          <div className="overflow-hidden rounded-[28px] border border-[#E4E4E7] bg-white">
            <div className="flex items-center justify-between border-b border-[#E4E4E7] px-6 py-5">
              <h2 className="font-display text-[18px] font-medium text-[#0A0A0A]">
                Telemetry Audit History
              </h2>
              <span className="rounded-full bg-[#F3F3F1] px-3 py-1 font-mono text-[10.5px] uppercase tracking-[0.08em] text-[#52525B]">
                {scans.length} recorded runs
              </span>
            </div>

            {scans.length === 0 ? (
              <div className="px-6 py-12 text-center text-[13.5px] text-[#737373]">
                No audits recorded under this account yet. Run a live scan from
                the Monitored Stores tab.
              </div>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full min-w-[680px] border-collapse text-left text-[13px]">
                  <thead>
                    <tr className="border-b border-[#E4E4E7] bg-[#F7F7F5] font-mono text-[10px] uppercase tracking-[0.08em] text-[#737373]">
                      <th className="px-6 py-3.5 font-medium">Domain</th>
                      <th className="px-4 py-3.5 font-medium">Run Status</th>
                      <th className="px-4 py-3.5 font-medium">Critical Issues</th>
                      <th className="px-4 py-3.5 font-medium">Timestamp</th>
                      <th className="px-6 py-3.5 text-right font-medium">Report</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[#E4E4E7]">
                    {scans.map((sc) => {
                      const coverage =
                        sc.status === "completed" ? evaluateScanCoverage(sc) : null;
                      return (
                        <tr key={sc.id} className="transition-colors hover:bg-[#FAFAFA]">
                          <td className="px-6 py-4 font-mono text-[#0A0A0A]">
                            {sc.domain}
                          </td>
                          <td className="px-4 py-4 font-mono text-[10px] uppercase">
                            {sc.status === "failed" ? (
                              <span className="rounded-full border border-[#FECACA] bg-[#FEF2F2] px-2.5 py-0.5 text-[#991B1B]">
                                FAILED
                              </span>
                            ) : coverage?.verdict === "pass" ? (
                              <span className="rounded-full border border-[#A7F3D0] bg-[#ECFDF5] px-2.5 py-0.5 text-[#065F46]">
                                VERIFIED PASS
                              </span>
                            ) : coverage?.verdict === "fail" ? (
                              <span className="rounded-full border border-[#FECACA] bg-[#FEF2F2] px-2.5 py-0.5 text-[#991B1B]">
                                FAIL
                              </span>
                            ) : coverage?.verdict === "partial" ? (
                              <span className="rounded-full border border-[#FDE68A] bg-[#FFFBEB] px-2.5 py-0.5 text-[#92400E]">
                                PARTIAL
                              </span>
                            ) : coverage?.verdict === "unverified" ? (
                              <span className="rounded-full border border-[#FDE68A] bg-[#FFFBEB] px-2.5 py-0.5 text-[#92400E]">
                                NOT TESTED
                              </span>
                            ) : (
                              <span className="rounded-full border border-[#D4D4D8] bg-[#F3F3F1] px-2.5 py-0.5 text-[#52525B]">
                                {sc.status}
                              </span>
                            )}
                          </td>
                          <td className="px-4 py-4 font-mono text-[#0A0A0A]">
                            {coverage ? coverage.criticalCount : sc.bug_count}
                          </td>
                          <td className="px-4 py-4 text-[12px] text-[#737373]">
                            {formatUtcShort(sc.created_at)}
                          </td>
                          <td className="px-6 py-4 text-right">
                            <Link
                              href={`/report/${sc.id}`}
                              className="inline-flex rounded-full border border-[#D4D4D8] px-3.5 py-1 text-[12px] font-medium text-[#0A0A0A] transition-colors hover:border-[#0A0A0A]"
                            >
                              Open report
                            </Link>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        )}

        {/* TAB 3: BILLING & 4-TIER PLAN ENTITLEMENTS */}
        {tab === "billing" && (
          <div className="space-y-6">
            <div className="rounded-[28px] border border-[#E4E4E7] bg-white p-7">
              <div className="flex flex-wrap items-center justify-between gap-4">
                <div>
                  <div className="font-mono text-[10px] uppercase tracking-[0.1em] text-[#737373]">
                    {user.creator_grant ? "Complimentary Creator Entitlement" : "Current Subscription"}
                  </div>
                  <div className="mt-1.5 flex flex-wrap items-center gap-3">
                    <h2 className="font-display text-[26px] font-medium text-[#0A0A0A]">
                      {user.creator_grant ? "Creator Access (Agency Limits)" : `${planInfo.name} Plan`}
                    </h2>
                    <span className="rounded-full bg-[#0A0A0A] px-3 py-0.5 font-mono text-[10px] uppercase tracking-[0.06em] text-white">
                      {user.creator_grant ? "creator grant" : user.plan_status}
                    </span>
                  </div>
                  <p className="mt-1.5 text-[13.5px] text-[#52525B]">
                    Monitored store capacity: {stores.length} used of{" "}
                    {user.store_limit} allowed · {planInfo.dailyFreeScans} manual audits/24h · {planInfo.sweepCadence} · SLA:{" "}
                    {planInfo.slaLabel}.
                  </p>
                </div>

                {user.current_period_end && (
                  <div
                    className="rounded-full bg-[#F3F3F1] px-4 py-1.5 font-mono text-[12px] text-[#52525B]"
                    suppressHydrationWarning
                  >
                    Renews{" "}
                    {new Date(user.current_period_end).toLocaleDateString("en-US", {
                      dateStyle: "medium",
                    })}
                  </div>
                )}
              </div>

              {billingMessage && (
                <div className="mt-4 rounded-2xl border border-[#0A0A0A] bg-[#F7F7F5] px-4 py-3 text-[13px] text-[#0A0A0A]">
                  {billingMessage}
                </div>
              )}
            </div>

            <div className="grid grid-cols-1 gap-5 lg:grid-cols-3">
              {(["starter", "agency", "scale"] as const).map((tier) => {
                const info = PLAN_LIMITS[tier];
                const isCurrent = user.plan_tier === tier;
                const isAgency = tier === "agency";
                return (
                  <div
                    key={tier}
                    className={`flex flex-col justify-between rounded-[28px] p-7 ${
                      isAgency
                        ? "border border-[#0A0A0A] bg-[#0A0A0A] text-white"
                        : "border border-[#E4E4E7] bg-white text-[#0A0A0A]"
                    }`}
                  >
                    <div>
                      <div className="flex items-center justify-between gap-2">
                        <span
                          className={`font-mono text-[11px] font-semibold uppercase tracking-[0.12em] ${
                            isAgency ? "text-white" : "text-[#737373]"
                          }`}
                        >
                          {info.name}
                        </span>
                        <span
                          className={`rounded-full px-3 py-0.5 font-mono text-[10px] uppercase ${
                            isAgency
                              ? "bg-white text-[#0A0A0A] font-semibold"
                              : "bg-[#F3F3F1] text-[#52525B]"
                          }`}
                        >
                          {info.storeLimit} stores
                        </span>
                      </div>
                      <div className="mt-4 flex items-baseline gap-1.5">
                        <span className="font-display text-[44px] font-medium leading-none tracking-[-0.04em]">
                          ${info.priceUsd}
                        </span>
                        <span className="font-mono text-[12px] text-[#737373]">
                          / month
                        </span>
                      </div>
                      <div
                        className={`mt-2 font-mono text-[11.5px] ${
                          isAgency ? "text-[#A3A3A3]" : "text-[#52525B]"
                        }`}
                      >
                        {info.sweepCadence}
                      </div>
                      <p
                        className={`mt-3 text-[13px] leading-relaxed ${
                          isAgency ? "text-[#B5B5B5]" : "text-[#52525B]"
                        }`}
                      >
                        {info.description}
                      </p>

                      <ul
                        className={`mt-5 space-y-2.5 border-t pt-5 text-[12.5px] ${
                          isAgency
                            ? "border-[#242424] text-[#E5E5E5]"
                            : "border-[#E4E4E7] text-[#0A0A0A]"
                        }`}
                      >
                        {info.features.slice(0, 5).map((f) => (
                          <li key={f.label} className="flex items-start gap-2.5">
                            <span
                              className={`mt-1.5 h-1.5 w-1.5 shrink-0 rounded-full ${
                                isAgency ? "bg-[#10B981]" : "bg-[#059669]"
                              }`}
                            />
                            <span>{f.label}</span>
                          </li>
                        ))}
                      </ul>
                    </div>

                    <div className="mt-7">
                      <button
                        type="button"
                        disabled={isCurrent || upgradingTier === tier}
                        onClick={() => handleUpgrade(tier)}
                        className={`inline-flex h-11 w-full cursor-pointer items-center justify-center rounded-full border px-5 text-[13px] font-semibold transition-colors disabled:cursor-not-allowed disabled:opacity-50 ${
                          isAgency
                            ? "border-white bg-white text-[#0A0A0A] hover:bg-[#E5E5E5]"
                            : "border-[#0A0A0A] bg-[#0A0A0A] text-white hover:bg-[#262626]"
                        }`}
                      >
                        {isCurrent
                          ? "Current active plan"
                          : upgradingTier === tier
                            ? "Processing..."
                            : liveRazorpayConfigured
                              ? `Upgrade via Razorpay ($${info.priceUsd}/mo)`
                              : `Activate ${info.name} (Local Preview)`}
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>

            <div className="rounded-2xl border border-[#E4E4E7] bg-white px-6 py-4 text-[13px] text-[#52525B]">
              Need an invoice, tax receipt, custom 100+ store enterprise quota,
              or immediate cancellation?{" "}
              <button
                type="button"
                onClick={() => setTab("support")}
                className="cursor-pointer font-medium text-[#0A0A0A] underline underline-offset-4 hover:text-[#52525B]"
              >
                Open a billing support ticket directly here
              </button>
              .
            </div>
          </div>
        )}

        {/* TAB 4: IN-APP CUSTOMER CARE */}
        {tab === "support" && (
          <div className="grid grid-cols-1 gap-6 lg:grid-cols-12">
            <div className="rounded-[28px] border border-[#E4E4E7] bg-white p-7 lg:col-span-6">
              <div className="font-mono text-[10px] uppercase tracking-[0.12em] text-[#737373]">
                Direct Engineering Support · {planInfo.slaLabel}
              </div>
              <h2 className="mt-1.5 font-display text-[22px] font-medium text-[#0A0A0A]">
                Open a support ticket
              </h2>
              <p className="mt-1 text-[13px] text-[#52525B]">
                Your workspace tier ({planInfo.name}) and email are attached
                automatically.
              </p>
              <div className="mt-5">
                <SupportTicketForm
                  user={user}
                  compact
                  onTicketCreated={(t) => setTickets((prev) => [t, ...prev])}
                />
              </div>
            </div>

            <div className="rounded-[28px] border border-[#E4E4E7] bg-white p-7 lg:col-span-6">
              <h2 className="font-display text-[20px] font-medium text-[#0A0A0A]">
                Your support history ({tickets.length})
              </h2>
              {tickets.length === 0 ? (
                <p className="mt-4 text-[13px] text-[#737373]">
                  No support tickets submitted from this workspace yet.
                </p>
              ) : (
                <div className="mt-4 space-y-3">
                  {tickets.map((t) => (
                    <div
                      key={t.id}
                      className="rounded-2xl border border-[#E4E4E7] bg-[#FAFAFA] p-4"
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span className="font-mono text-[12px] font-medium text-[#0A0A0A]">
                          {t.ticket_code} · {t.subject}
                        </span>
                        <span className="rounded-full border border-[#D4D4D8] bg-white px-2.5 py-0.5 font-mono text-[10px] uppercase text-[#52525B]">
                          {t.status}
                        </span>
                      </div>
                      <div className="mt-1 font-mono text-[11px] text-[#737373]">
                        {t.category}
                        {t.store_domain ? ` · ${t.store_domain}` : ""}
                      </div>
                      <p className="mt-2 text-[13px] text-[#52525B]">
                        {t.message}
                      </p>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>
        )}
      </main>
    </div>
  );
}
