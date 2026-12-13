import { NextResponse } from "next/server";
import { getCurrentUser, listUserScans } from "@/lib/data";
import { enqueueLiveScan } from "@/lib/scan-enqueue";
import { getClientIp } from "@/lib/security";

export async function GET() {
  const user = await getCurrentUser();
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
          runnerMode: outcome.runnerMode,
        },
        { status: outcome.status, headers }
      );
    }

    return NextResponse.json(
      {
        scan: outcome.scan,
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
