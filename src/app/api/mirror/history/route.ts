import { NextResponse } from "next/server";
import { requireKv } from "@/lib/apiGuard";
import { mirrorFillHistory } from "@/lib/mirror/engine";

export const dynamic = "force-dynamic";

/** My fills vs hers, one row per day and account copied from. Behind the site login. */
export async function GET() {
  const missing = requireKv();
  if (missing) return missing;
  return NextResponse.json({ days: await mirrorFillHistory() }, { headers: { "Cache-Control": "no-store" } });
}
