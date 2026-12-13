import { NextResponse } from "next/server";
import { getCurrentUser } from "@/lib/data";
import { isSupabaseServerConfigured } from "@/lib/supabase/server";

export async function GET() {
  const user = await getCurrentUser();
  return NextResponse.json({
    user,
    authMode: isSupabaseServerConfigured() ? "supabase-cloud" : "local-sqlite",
    googleOAuthEnabled: isSupabaseServerConfigured(),
  });
}
