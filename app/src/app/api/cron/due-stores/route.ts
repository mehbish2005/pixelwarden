import crypto from "node:crypto";
import { NextResponse } from "next/server";
import { listDueMonitoredStoresAndCreateScans } from "@/lib/data";

/**
 * Signed Hourly Recurring Monitoring Orchestrator:
 * Called every hour by GitHub Actions (`cron: "0 * * * *"`).
 * Evaluates all active paid monitored stores against their tier cadence:
 *   - Scale ($299/mo): 6-hour sweeps (4x daily, up to 50 stores)
 *   - Agency ($99/mo): 12-hour sweeps (twice daily, up to 15 stores)
 *   - Starter ($49/mo): 24-hour sweeps (daily, up to 3 stores)
 * Creates scan records in DB and returns the batch for Chromium execution.
 */
export async function POST(req: Request) {
  const secret = process.env.SCANNER_WEBHOOK_SECRET;
  if (!secret) {
    return NextResponse.json(
      { error: "SCANNER_WEBHOOK_SECRET not configured." },
      { status: 500 }
    );
  }

  const rawBody = await req.text();
  const signature = req.headers.get("x-pixelwarden-signature") || "";
  const expected = crypto
    .createHmac("sha256", secret)
    .update(rawBody)
    .digest("hex");

  const sigBuf = Buffer.from(signature);
  const expBuf = Buffer.from(expected);
  if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) {
    return NextResponse.json({ error: "Invalid cron signature." }, { status: 401 });
  }

  try {
    const due = await listDueMonitoredStoresAndCreateScans();
    return NextResponse.json({
      ok: true,
      count: due.length,
      due,
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : "Failed to load due stores.";
    return NextResponse.json({ error: message }, { status: 500 });
  }
}
