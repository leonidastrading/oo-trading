import { NextResponse, type NextRequest } from "next/server";
import { requireKv } from "@/lib/apiGuard";
import { mirrorCronAuthorized } from "@/lib/mirror/config";
import { listenerCreds, listenerHeartbeat, mirrorStatus, pollMirror } from "@/lib/mirror/engine";

export const dynamic = "force-dynamic";
export const maxDuration = 45;

/**
 * Inverse mirror poll, every minute. Vercel Cron sends "Authorization: Bearer <CRON_SECRET>"; an outside
 * scheduler can use the same header or ?key=<CRON_SECRET>. The Railway listener calls it (?source=stream) the
 * moment she gets a fill. Nothing else may call it.
 */
async function handle(req: NextRequest) {
  const arrived = Date.now();
  if (!mirrorCronAuthorized(req.headers.get("authorization"), req.nextUrl.searchParams.get("key"))) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  const missing = requireKv();
  if (missing) return missing;
  // The Railway listener asks this every minute: when paused it closes Alpaca's stream until resumed.
  if (req.nextUrl.searchParams.get("status") === "1") {
    await listenerHeartbeat(req.nextUrl.searchParams.get("stream"), Number(req.nextUrl.searchParams.get("since")));
    return NextResponse.json({ ok: true, ...(await mirrorStatus()) });
  }
  // The listener fetches her dashboard-saved keys here (null = use its own env vars). Never cached.
  if (req.nextUrl.searchParams.get("creds") === "1") {
    return NextResponse.json({ ok: true, creds: await listenerCreds() }, { headers: { "Cache-Control": "no-store" } });
  }
  const src = req.nextUrl.searchParams.get("source");
  // The listener's clock times (when it heard her fill, when it called), for the per-step timing.
  const num = (k: string) => {
    const v = Number(req.nextUrl.searchParams.get(k));
    return Number.isFinite(v) && v > 0 ? v : null;
  };
  // The listener sends the fills it heard (JSON body); the engine checks them before using any.
  const body = src === "stream" && req.method === "POST" ? await req.json().catch(() => null) : null;
  const r = await pollMirror(src === "stream" ? "stream" : src === "check" ? "check" : "cron", { arrived, heard: num("heard"), sent: num("sent"), tries: num("try"), streamFills: body?.fills ? body : undefined });
  return NextResponse.json(r, { status: r.ok || r.busy ? 200 : 500 });
}

export const GET = handle;
export const POST = handle;
