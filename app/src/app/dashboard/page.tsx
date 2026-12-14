import React, { Suspense } from "react";
import { redirect } from "next/navigation";
import { DashboardClient } from "@/components/DashboardClient";
import {
  countRecentScans24h,
  getCurrentUser,
  listUserScans,
  listUserStores,
  listUserSupportTickets,
} from "@/lib/data";
import { isSupabaseServerConfigured } from "@/lib/supabase/server";

export default async function DashboardPage() {
  const user = await getCurrentUser();
  if (!user) {
    redirect("/login?next=/dashboard");
  }

  const [stores, scans, tickets, usedScans24h] = await Promise.all([
    listUserStores(user.id),
    listUserScans(user.id, 30),
    listUserSupportTickets(user.id),
    countRecentScans24h({ userId: user.id }).catch(() => 0),
  ]);

  const liveRazorpayConfigured = Boolean(
    (process.env.RAZORPAY_KEY_ID?.trim() &&
      process.env.RAZORPAY_KEY_SECRET?.trim()) ||
      ((process.env.NEXT_PUBLIC_RAZORPAY_STARTER_LINK ||
        process.env.NEXT_PUBLIC_RAZORPAY_STORE_LINK) &&
        process.env.NEXT_PUBLIC_RAZORPAY_AGENCY_LINK)
  );

  return (
    <Suspense
      fallback={
        <div className="min-h-screen bg-[#F3F3F1]">
          <div className="h-16 border-b border-[#222222] bg-[#0A0A0A]" />
        </div>
      }
    >
      <DashboardClient
        initialUser={user}
        initialStores={stores}
        initialScans={scans}
        initialTickets={tickets}
        initialUsedScans24h={usedScans24h}
        authMode={isSupabaseServerConfigured() ? "supabase-cloud" : "local-sqlite"}
        liveRazorpayConfigured={liveRazorpayConfigured}
      />
    </Suspense>
  );
}
