import fs from "node:fs";
import path from "node:path";
import { NextResponse } from "next/server";

const PROOFS_DIR = path.resolve(process.cwd(), ".data/proofs");

export async function GET(
  _req: Request,
  context: { params: Promise<{ id: string }> }
) {
  const { id } = await context.params;
  // Strict path-traversal protection: only alphanumeric, hyphen, underscore IDs allowed
  const cleanId = id.replace(/\.png$/i, "");
  if (!/^[a-zA-Z0-9_-]{4,48}$/.test(cleanId)) {
    return NextResponse.json({ error: "Invalid proof card ID." }, { status: 400 });
  }

  const filePath = path.join(PROOFS_DIR, `${cleanId}.png`);
  if (!filePath.startsWith(PROOFS_DIR) || !fs.existsSync(filePath)) {
    return NextResponse.json({ error: "Proof card not found." }, { status: 404 });
  }

  const buf = fs.readFileSync(filePath);
  return new NextResponse(buf, {
    status: 200,
    headers: {
      "Content-Type": "image/png",
      "Cache-Control": "public, max-age=86400, immutable",
      "X-Content-Type-Options": "nosniff",
    },
  });
}
