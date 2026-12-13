import { NextResponse } from "next/server";
import {
  activatePartnerAccount,
  getCurrentUser,
  getPartnerPortalData,
} from "@/lib/data";

export async function GET() {
  const user = await getCurrentUser();
  if (!user) {
    return NextResponse.json({ user: null, partner: null });
  }
  if (!user.is_partner || !user.partner_code) {
    return NextResponse.json({ user, partner: null });
  }
  const stats = await getPartnerPortalData(user.partner_code);
  return NextResponse.json({
    user,
    partner: {
      partnerCode: user.partner_code,
      ...stats,
    },
  });
}

export async function POST(req: Request) {
  const user = await getCurrentUser();
  if (!user) {
    return NextResponse.json({ error: "Sign in to activate your partner link." }, { status: 401 });
  }
  const body = await req.json().catch(() => ({}));
  const res = await activatePartnerAccount(
    user,
    body.partnerCode ? String(body.partnerCode) : undefined
  );
  if (res.error || !res.partnerCode) {
    return NextResponse.json({ error: res.error || "Could not activate partner." }, { status: 400 });
  }
  const stats = await getPartnerPortalData(res.partnerCode);
  return NextResponse.json({
    partner: {
      partnerCode: res.partnerCode,
      ...stats,
    },
  });
}
