"use client";

import React, { useState } from "react";
import { useRouter } from "next/navigation";
import { ArrowRight } from "lucide-react";

export function QuickScanForm({
  defaultDomain = "",
  buttonLabel = "Run free live check",
  dark = true,
}: {
  defaultDomain?: string;
  buttonLabel?: string;
  dark?: boolean;
}) {
  const router = useRouter();
  const [domain, setDomain] = useState(defaultDomain);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    const cleaned = domain.trim();
    if (!cleaned) {
      setError("Enter a storefront domain (e.g. yourstore.com).");
      return;
    }
    setSubmitting(true);
    try {
      const res = await fetch("/api/scans", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ domain: cleaned }),
      });
      const data = await res.json();
      if (!res.ok || !data?.scan?.id) {
        setError(data?.error || "Unable to launch audit for that domain.");
        setSubmitting(false);
        return;
      }
      router.push(`/report/${data.scan.id}`);
    } catch {
      setError("Network error starting scan. Try again.");
      setSubmitting(false);
    }
  }

  return (
    <div>
      <form
        onSubmit={handleSubmit}
        className={`flex flex-col gap-2.5 sm:flex-row sm:items-center ${
          dark ? "" : ""
        }`}
      >
        <input
          type="text"
          value={domain}
          onChange={(e) => setDomain(e.target.value)}
          placeholder="yourstore.com"
          aria-label="Storefront domain to audit"
          className={`h-11 flex-1 rounded-full border px-4 text-[13.5px] focus:outline-none ${
            dark
              ? "border-[#333333] bg-[#141414] text-white placeholder:text-[#737373] focus:border-white"
              : "border-[#D4D4D8] bg-white text-[#0A0A0A] placeholder:text-[#737373] focus:border-[#0A0A0A]"
          }`}
        />
        <button
          type="submit"
          disabled={submitting}
          className={`inline-flex h-11 shrink-0 cursor-pointer items-center justify-center gap-1.5 rounded-full px-5 text-[13px] font-semibold transition-colors disabled:opacity-60 ${
            dark
              ? "bg-white text-[#0A0A0A] hover:bg-[#E5E5E5]"
              : "bg-[#0A0A0A] text-white hover:bg-[#262626]"
          }`}
        >
          <span>{submitting ? "Launching browser..." : buttonLabel}</span>
          <ArrowRight className="h-3.5 w-3.5" strokeWidth={2} />
        </button>
      </form>
      {error && (
        <p className="mt-2 text-[12px] text-[#F87171]" role="alert">
          {error}
        </p>
      )}
    </div>
  );
}
