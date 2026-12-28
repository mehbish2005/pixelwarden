import { NextResponse } from "next/server";
import { cookies } from "next/headers";
import { REFERRAL_COOKIE, registerUser } from "@/lib/data";
import { checkRateLimit, getClientIp } from "@/lib/security";

export async function POST(req: Request) {
  const ip = getClientIp(req);
  const rl = checkRateLimit(`auth:signup:${ip}`, 10, 15 * 60 * 1000);
  if (!rl.allowed) {
    return NextResponse.json(
      { error: "Too many signup attempts. Please wait a few minutes." },
      { status: 429, headers: { "Retry-After": String(rl.retryAfterSeconds) } }
    );
  }

  try {
    const body = await req.json();
    const cookieStore = await cookies();
    const referredByCode =
      body.referredByCode || cookieStore.get(REFERRAL_COOKIE)?.value || null;

    const result = await registerUser({
      email: String(body.email || "").slice(0, 180),
      password: String(body.password || "").slice(0, 128),
      fullName: body.fullName ? String(body.fullName).slice(0, 80) : undefined,
      companyName: body.companyName ? String(body.companyName).slice(0, 80) : undefined,
      referredByCode: referredByCode ? String(referredByCode).slice(0, 32) : null,
      nextPath: body.nextPath ? String(body.nextPath).slice(0, 300) : null,
    });

    if (result.error) {
      return NextResponse.json({ error: result.error }, { status: 400 });
    }
    return NextResponse.json(
      {
        user: result.user,
        requiresEmailConfirmation: Boolean(result.requiresEmailConfirmation),
      },
      { status: 201 }
    );
  } catch {
    return NextResponse.json({ error: "Invalid request payload." }, { status: 400 });
  }
}
