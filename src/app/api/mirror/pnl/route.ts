import { NextResponse } from "next/server";
import { requireKv } from "@/lib/apiGuard";
import { mirrorPnl } from "@/lib/mirror/engine";

export const dynamic = "force-dynamic";

/** Mirror P/L (mine and hers) for today and this week, with today's curves. Behind the site login. */
export async function GET() {
  const missing = requireKv();
  if (missing) return missing;
  return NextResponse.json(await mirrorPnl(), { headers: { "Cache-Control": "no-store" } });
}
