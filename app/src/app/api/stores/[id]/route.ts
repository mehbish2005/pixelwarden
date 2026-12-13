import { NextResponse } from "next/server";
import {
  getCurrentUser,
  removeMonitoredStore,
  updateMonitoredStore,
} from "@/lib/data";
import { enqueueLiveScan } from "@/lib/scan-enqueue";
import { getClientIp } from "@/lib/security";

/**
 * POST /api/stores/[id] -> Triggers an immediate on-demand rescan for an owned store
 * routed strictly through `enqueueLiveScan` (enforcing active subscription, quota,
 * burst rate limit, SSRF guard, pinned SKU, and in-flight lock).
 */
export async function POST(
  req: Request,
  context: { params: Promise<{ id: string }> }
) {
  const user = await getCurrentUser();
  if (!user) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  const { id } = await context.params;
  const outcome = await enqueueLiveScan({
    user,
    ip: getClientIp(req),
    storeId: id,
  });

  if (!outcome.ok) {
    const headers: Record<string, string> = {};
    if (outcome.retryAfterSeconds) {
      headers["Retry-After"] = String(outcome.retryAfterSeconds);
    }
    return NextResponse.json(
      {
        error: outcome.error,
        code: outcome.code,
        scan: outcome.scan,
      },
      { status: outcome.status, headers }
    );
  }

  return NextResponse.json({ scan: outcome.scan, quota: outcome.quota }, { status: 201 });
}

/**
 * PATCH /api/stores/[id] -> Updates alert toggle, alert email, label, expected baseline IDs, or pinned product URL
 */
export async function PATCH(
  req: Request,
  context: { params: Promise<{ id: string }> }
) {
  const user = await getCurrentUser();
  if (!user) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  const { id } = await context.params;
  try {
    const body = await req.json();
    const parseIds = (raw: unknown): string[] | undefined => {
      if (raw === undefined) return undefined;
      if (Array.isArray(raw)) return raw.map((x) => String(x || "").trim()).filter(Boolean);
      return String(raw || "")
        .split(/[\s,;]+/)
        .map((x) => x.trim())
        .filter(Boolean);
    };

    const res = await updateMonitoredStore({
      userId: user.id,
      storeId: id,
      alertsEnabled:
        typeof body.alertsEnabled === "boolean" ? body.alertsEnabled : undefined,
      alertEmail:
        typeof body.alertEmail === "string" ? body.alertEmail.slice(0, 180) : undefined,
      label: typeof body.label === "string" ? body.label.slice(0, 80) : undefined,
      expectedGa4Ids: parseIds(body.expectedGa4Ids),
      expectedMetaIds: parseIds(body.expectedMetaIds),
      pinnedProductUrl:
        body.pinnedProductUrl !== undefined
          ? body.pinnedProductUrl === null
            ? null
            : String(body.pinnedProductUrl).slice(0, 300)
          : undefined,
    });
    if (res.error || !res.store) {
      const notFound = /not found/i.test(res.error || "");
      return NextResponse.json(
        { error: res.error || "Unable to update store." },
        { status: notFound ? 404 : 400 }
      );
    }
    return NextResponse.json({ store: res.store });
  } catch {
    return NextResponse.json({ error: "Invalid request payload." }, { status: 400 });
  }
}

/**
 * DELETE /api/stores/[id] -> Removes an owned store from monitoring
 */
export async function DELETE(
  _req: Request,
  context: { params: Promise<{ id: string }> }
) {
  const user = await getCurrentUser();
  if (!user) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  const { id } = await context.params;
  const removed = await removeMonitoredStore(user.id, id);
  if (!removed) {
    return NextResponse.json({ error: "Store not found." }, { status: 404 });
  }
  return NextResponse.json({ ok: true });
}
