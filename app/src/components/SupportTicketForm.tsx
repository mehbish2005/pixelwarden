"use client";

import React, { useState } from "react";
import type { SupportTicket, UserProfile } from "@/lib/types";

interface SupportTicketFormProps {
  user?: UserProfile | null;
  defaultDomain?: string;
  onTicketCreated?: (ticket: SupportTicket) => void;
  compact?: boolean;
}

const CATEGORIES = [
  "Audit Question / False Positive Review",
  "Store / GTM / Stape / Elevar Setup Help",
  "Billing, Invoices & Plan Changes",
  "Custom Agency / Scale Onboarding (50+ Stores)",
  "Partner Program Inquiry",
];

export function SupportTicketForm({
  user,
  defaultDomain = "",
  onTicketCreated,
  compact = false,
}: SupportTicketFormProps) {
  const [email, setEmail] = useState(user?.email || "");
  const [category, setCategory] = useState(CATEGORIES[0]);
  const [storeDomain, setStoreDomain] = useState(defaultDomain);
  const [subject, setSubject] = useState("");
  const [message, setMessage] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [created, setCreated] = useState<{ ticket: SupportTicket; sla: string } | null>(
    null
  );

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    setSubmitting(true);

    try {
      const res = await fetch("/api/support", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          email: user?.email || email,
          category,
          storeDomain,
          subject,
          message,
        }),
      });
      const data = await res.json();
      if (!res.ok) {
        setError(data.error || "Could not submit ticket.");
        setSubmitting(false);
        return;
      }
      setCreated({ ticket: data.ticket, sla: data.sla });
      setSubject("");
      setMessage("");
      onTicketCreated?.(data.ticket);
    } catch {
      setError("Network error while sending support request.");
    } finally {
      setSubmitting(false);
    }
  }

  if (created) {
    return (
      <div className="rounded-[24px] border border-[#0A0A0A] bg-[#F7F7F5] p-6">
        <div className="font-mono text-[11px] uppercase tracking-[0.1em] text-[#0A0A0A]">
          TICKET RECEIVED · {created.ticket.ticket_code}
        </div>
        <h3 className="mt-2 font-display text-[20px] font-medium text-[#0A0A0A]">
          Request logged with PixelWarden Engineering.
        </h3>
        <p className="mt-2 text-[13px] leading-relaxed text-[#52525B]">
          Confirmation dispatched to{" "}
          <span className="font-mono text-[#0A0A0A]">{created.ticket.email}</span>.
          Target response SLA:{" "}
          <span className="font-medium text-[#0A0A0A]">{created.sla}</span>.
        </p>
        <button
          type="button"
          onClick={() => setCreated(null)}
          className="mt-5 inline-flex h-10 cursor-pointer items-center rounded-full border border-[#0A0A0A] bg-white px-5 text-[12.5px] font-medium text-[#0A0A0A] transition-colors hover:bg-[#0A0A0A] hover:text-white"
        >
          Submit another request
        </button>
      </div>
    );
  }

  return (
    <form onSubmit={handleSubmit} className={compact ? "space-y-4" : "space-y-5"}>
      {!user && (
        <div>
          <label className="block font-mono text-[11px] uppercase tracking-[0.08em] text-[#52525B]">
            Work email
          </label>
          <input
            type="email"
            required
            value={email}
            onChange={(e) => setEmail(e.target.value)}
            placeholder="name@company.com"
            className="mt-1.5 h-11 w-full rounded-2xl border border-[#D4D4D8] bg-white px-4 text-[14px] text-[#0A0A0A] placeholder:text-[#A3A3A3] focus:border-[#0A0A0A] focus:outline-none"
          />
        </div>
      )}

      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
        <div>
          <label className="block font-mono text-[11px] uppercase tracking-[0.08em] text-[#52525B]">
            Topic
          </label>
          <select
            value={category}
            onChange={(e) => setCategory(e.target.value)}
            className="mt-1.5 h-11 w-full rounded-2xl border border-[#D4D4D8] bg-white px-4 text-[13px] text-[#0A0A0A] focus:border-[#0A0A0A] focus:outline-none"
          >
            {CATEGORIES.map((c) => (
              <option key={c} value={c}>
                {c}
              </option>
            ))}
          </select>
        </div>

        <div>
          <label className="block font-mono text-[11px] uppercase tracking-[0.08em] text-[#52525B]">
            Affected storefront domain (optional)
          </label>
          <input
            type="text"
            value={storeDomain}
            onChange={(e) => setStoreDomain(e.target.value)}
            placeholder="store-domain.com"
            className="mt-1.5 h-11 w-full rounded-2xl border border-[#D4D4D8] bg-white px-4 font-mono text-[13px] text-[#0A0A0A] placeholder:font-sans placeholder:text-[#A3A3A3] focus:border-[#0A0A0A] focus:outline-none"
          />
        </div>
      </div>

      <div>
        <label className="block font-mono text-[11px] uppercase tracking-[0.08em] text-[#52525B]">
          Subject
        </label>
        <input
          type="text"
          required
          value={subject}
          onChange={(e) => setSubject(e.target.value)}
          placeholder="Short summary of your question or issue"
          className="mt-1.5 h-11 w-full rounded-2xl border border-[#D4D4D8] bg-white px-4 text-[14px] text-[#0A0A0A] placeholder:text-[#A3A3A3] focus:border-[#0A0A0A] focus:outline-none"
        />
      </div>

      <div>
        <label className="block font-mono text-[11px] uppercase tracking-[0.08em] text-[#52525B]">
          Details
        </label>
        <textarea
          required
          rows={compact ? 4 : 5}
          value={message}
          onChange={(e) => setMessage(e.target.value)}
          placeholder="Include report URL, pixel IDs, or what you expect to fire..."
          className="mt-1.5 w-full rounded-2xl border border-[#D4D4D8] bg-white p-4 text-[14px] text-[#0A0A0A] placeholder:text-[#A3A3A3] focus:border-[#0A0A0A] focus:outline-none"
        />
      </div>

      {error && (
        <div className="rounded-2xl border border-[#FECACA] bg-[#FEF2F2] px-4 py-3 text-[13px] text-[#991B1B]">
          {error}
        </div>
      )}

      <button
        type="submit"
        disabled={submitting}
        className="inline-flex h-11 cursor-pointer items-center justify-center rounded-full border border-[#0A0A0A] bg-[#0A0A0A] px-6 text-[13px] font-medium text-white transition-colors hover:bg-[#262626] disabled:opacity-60"
      >
        {submitting ? "Submitting request..." : "Submit support ticket"}
      </button>
    </form>
  );
}
