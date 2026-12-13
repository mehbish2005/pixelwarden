import { NextResponse } from "next/server";
import { getCurrentUser, getStoreHealthHistory } from "@/lib/data";

/**
 * GET /api/stores/[id]/history
 * Returns 7-day check reliability metrics, chronological first-seen/resolved
 * regression incidents, and a 1-click copyable Weekly Client Health Summary.
 */
export async function GET(
  _req: Request,
  context: { params: Promise<{ id: string }> }
) {
  const user = await getCurrentUser();
  if (!user) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  const { id } = await context.params;
  const history = await getStoreHealthHistory(user.id, id);
  if (!history) {
    return NextResponse.json({ error: "Store not found." }, { status: 404 });
  }
  return NextResponse.json(history);
}
