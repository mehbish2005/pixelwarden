import { NextResponse } from "next/server";
import { countRecentScans24h, getCurrentUser, listUserScans, toPublicScanDto } from "@/lib/data";
import { enqueueLiveScan } from "@/lib/scan-enqueue";
import { getClientIp } from "@/lib/security";
import { PLAN_LIMITS } from "@/lib/types";

export async function GET(req: Request) {
  const url = new URL(req.url);
  const user = await getCurrentUser();

  if (url.searchParams.get("quota") === "1") {
    const ip = getClientIp(req);
    const tier = user?.plan_tier || "free";
    const dailyLimit = PLAN_LIMITS[tier].dailyFreeScans;
    const used24h = await countRecentScans24h({
      userId: user?.id || null,
      requesterIp: ip,
    }).catch(() => 0);
    return NextResponse.json({
      tier,
      used24h,
      dailyLimit,
      remaining24h: Math.max(0, dailyLimit - used24h),
    });
  }

  if (!user) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  const scans = await listUserScans(user.id, 30);
  return NextResponse.json({ scans });
}

export async function POST(req: Request) {
  try {
    const user = await getCurrentUser();
    const ip = getClientIp(req);
    const body = await req.json();

    const outcome = await enqueueLiveScan({
      user,
      ip,
      domainInput: body.domain ? String(body.domain) : null,
      storeId: body.storeId ? String(body.storeId) : null,
    });

    const safeScan = outcome.scan ? toPublicScanDto(outcome.scan, user?.id) : undefined;

    if (!outcome.ok) {
      const headers: Record<string, string> = {};
      if (outcome.retryAfterSeconds) {
        headers["Retry-After"] = String(outcome.retryAfterSeconds);
      }
      return NextResponse.json(
        {
          error: outcome.error,
          code: outcome.code,
          scan: safeScan,
          runnerMode: outcome.runnerMode,
        },
        { status: outcome.status, headers }
      );
    }

    return NextResponse.json(
      {
        scan: safeScan,
        runnerMode: outcome.runnerMode,
        quota: outcome.quota,
      },
      { status: 201 }
    );
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Could not launch audit." },
      { status: 500 }
    );
  }
}
