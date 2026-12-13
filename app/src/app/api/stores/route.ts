import { NextResponse } from "next/server";
import {
  addMonitoredStore,
  getCurrentUser,
  isValidDomain,
  listUserStores,
  normalizeDomain,
} from "@/lib/data";
import { enqueueLiveScan } from "@/lib/scan-enqueue";
import { assertSafePublicDomain, getClientIp } from "@/lib/security";

export async function GET() {
  const user = await getCurrentUser();
  if (!user) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  const stores = await listUserStores(user.id);
  return NextResponse.json({
    stores,
    quota: { used: stores.length, limit: user.store_limit, planTier: user.plan_tier },
  });
}

export async function POST(req: Request) {
  const user = await getCurrentUser();
  if (!user) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  try {
    const body = await req.json();
    const domain = normalizeDomain(String(body.domain || ""));
    if (!isValidDomain(domain)) {
      return NextResponse.json(
        { error: "Enter a valid store domain (e.g. yourbrand.com)." },
        { status: 400 }
      );
    }

    const ssrfCheck = await assertSafePublicDomain(domain);
    if (!ssrfCheck.safe) {
      return NextResponse.json(
        { error: ssrfCheck.reason || "Domain failed security validation." },
        { status: 400 }
      );
    }

    const parseIds = (raw: unknown): string[] | undefined => {
      if (raw === undefined) return undefined;
      if (Array.isArray(raw)) return raw.map((x) => String(x || "").trim()).filter(Boolean);
      return String(raw || "")
        .split(/[\s,;]+/)
        .map((x) => x.trim())
        .filter(Boolean);
    };

    const res = await addMonitoredStore({
      user,
      domain,
      label: body.label ? String(body.label).slice(0, 80) : undefined,
      alertEmail: body.alertEmail ? String(body.alertEmail).slice(0, 180) : undefined,
      expectedGa4Ids: parseIds(body.expectedGa4Ids),
      expectedMetaIds: parseIds(body.expectedMetaIds),
      pinnedProductUrl:
        typeof body.pinnedProductUrl === "string" ? body.pinnedProductUrl.slice(0, 300) : undefined,
    });

    if (res.error || !res.store) {
      const status =
        res.code === "UPGRADE_REQUIRED" || res.code === "QUOTA_EXCEEDED" ? 403 : 400;
      return NextResponse.json({ error: res.error, code: res.code }, { status });
    }

    // Route initial baseline scan through the central enqueue service (quota + burst + lock + SSRF)
    const enqueue = await enqueueLiveScan({
      user,
      ip: getClientIp(req),
      storeId: res.store.id,
    });

    return NextResponse.json(
      {
        store: res.store,
        initialScan: enqueue.scan || null,
        dispatchError: enqueue.ok ? null : enqueue.error || null,
      },
      { status: 201 }
    );
  } catch {
    return NextResponse.json({ error: "Invalid request payload." }, { status: 400 });
  }
}
