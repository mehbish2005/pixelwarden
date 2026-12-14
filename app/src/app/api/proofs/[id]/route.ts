import fs from "node:fs";
import path from "node:path";
import { NextResponse } from "next/server";
import { getScanRecord } from "@/lib/data";

const PROOFS_DIR = path.resolve(process.cwd(), ".data/proofs");

/**
 * Same-origin Proof Card PNG endpoint supporting BOTH inline preview and forced attachment download (`?download=1`).
 * - Serves local `.data/proofs/<id>.png` in preview mode
 * - Proxies Supabase Storage `proof_png_url` same-origin in cloud mode so `<a href="/api/proofs/<id>?download=1">`
 *   reliably triggers a browser file download with `Content-Disposition: attachment` instead of navigating away.
 */
export async function GET(
  req: Request,
  context: { params: Promise<{ id: string }> }
) {
  const { id } = await context.params;
  const cleanId = id.replace(/\.png$/i, "");
  if (!/^[a-zA-Z0-9_-]{4,48}$/.test(cleanId)) {
    return NextResponse.json({ error: "Invalid proof card ID." }, { status: 400 });
  }

  const url = new URL(req.url);
  const asDownload = url.searchParams.get("download") === "1";

  const scan = await getScanRecord(cleanId).catch(() => null);
  const safeDomain = (scan?.domain || cleanId).replace(/[^a-zA-Z0-9.-]+/g, "_");
  const filename = `${safeDomain}_pixelwarden_proof.png`;

  const buildHeaders = (): Record<string, string> => {
    const headers: Record<string, string> = {
      "Content-Type": "image/png",
      "Cache-Control": "public, max-age=86400",
      "X-Content-Type-Options": "nosniff",
    };
    if (asDownload) {
      headers["Content-Disposition"] = `attachment; filename="${filename}"`;
    }
    return headers;
  };

  // 1. Local disk proof (dev/preview mode)
  const filePath = path.join(PROOFS_DIR, `${cleanId}.png`);
  if (filePath.startsWith(PROOFS_DIR) && fs.existsSync(filePath)) {
    const buf = fs.readFileSync(filePath);
    return new NextResponse(buf, { status: 200, headers: buildHeaders() });
  }

  // 2. Cloud Supabase Storage proof (proxied same-origin for strict Content-Disposition download)
  const remoteUrl = scan?.proof_png_url?.trim();
  const configuredSupa = process.env.NEXT_PUBLIC_SUPABASE_URL?.trim().replace(/\/+$/, "");
  if (
    remoteUrl &&
    /^https:\/\//i.test(remoteUrl) &&
    (!configuredSupa || remoteUrl.startsWith(configuredSupa))
  ) {
    try {
      const upstream = await fetch(remoteUrl, { cache: "no-store" });
      if (upstream.ok) {
        const arrayBuf = await upstream.arrayBuffer();
        return new NextResponse(Buffer.from(arrayBuf), {
          status: 200,
          headers: buildHeaders(),
        });
      }
    } catch {
      // Fall through to 404
    }
  }

  return NextResponse.json({ error: "Proof card not found." }, { status: 404 });
}
