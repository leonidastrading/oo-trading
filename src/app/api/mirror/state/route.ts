import { NextResponse } from "next/server";
import { requireKv } from "@/lib/apiGuard";
import { mirrorView } from "@/lib/mirror/engine";

export const dynamic = "force-dynamic";

/** Everything the mirror dashboard shows. Behind the site login like every page. */
export async function GET() {
  const missing = requireKv();
  if (missing) return missing;
  return NextResponse.json(await mirrorView(), { headers: { "Cache-Control": "no-store" } });
}
