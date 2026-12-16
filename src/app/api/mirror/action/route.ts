import { NextResponse, type NextRequest } from "next/server";
import { requireKv } from "@/lib/apiGuard";
import { approvePending, clearHerAlpacaKeys, rejectPending, setHerAlpacaKeys, switchHerAlpaca, flattenAll, setCaps, setCutoff, setOrdersCutoff, setStatsSkip, setEntryWindow, setDirection, setExtLimit, setLegShares, setTickers, setMirrorMode, setStopTp,
  setTargetStop, setMockPositions, setSizing } from "@/lib/mirror/engine";

export const dynamic = "force-dynamic";

/** Dashboard actions: mode, approve / reject a queued trade, correct the leg share counts. */
export async function POST(req: NextRequest) {
  const missing = requireKv();
  if (missing) return missing;
  const b = (await req.json().catch(() => null)) as { action?: string; mode?: string; id?: string; legs?: Record<string, unknown>; positions?: string; direction?: string; resetLegs?: boolean; sizing?: { mode?: string; shares?: unknown; multiplier?: unknown } | null; pct?: unknown; all?: boolean; tickers?: unknown; cutoff?: unknown; ordersCutoff?: unknown; who?: unknown; window?: { from?: unknown; to?: unknown } | null; order?: string; position?: unknown; openOrders?: unknown; keyId?: unknown; secret?: unknown; live?: unknown; slot?: unknown; on?: unknown; noFill?: unknown } | null;
  if (!b?.action) return NextResponse.json({ ok: false, error: "Missing action" }, { status: 400 });
  const r =
    b.action === "mode"
      ? await setMirrorMode(String(b.mode ?? ""))
      : b.action === "approve"
        ? await approvePending(String(b.id ?? ""))
        : b.action === "reject"
          ? await rejectPending(String(b.id ?? ""))
          : b.action === "legs"
            ? await setLegShares(b.legs ?? {})
            : b.action === "direction"
              ? await setDirection(String(b.direction ?? ""), b.resetLegs === true)
              : b.action === "sizing"
                ? await setSizing(b.sizing ?? null)
                : b.action === "flatten"
                  ? await flattenAll(b.all === true)
                  : b.action === "tickers"
                    ? await setTickers(b.tickers)
                    : b.action === "entryWindow"
                      ? await setEntryWindow(b.window ?? null)
                    : b.action === "cutoff"
                      ? await setCutoff(b.cutoff ?? null)
                    : b.action === "statsSkip"
                      ? await setStatsSkip({ who: b.who, id: b.id, on: b.on })
                    : b.action === "ordersCutoff"
                      ? await setOrdersCutoff(b.ordersCutoff ?? null)
                      : b.action === "caps"
                        ? await setCaps({ order: b.order, position: b.position })
                      : b.action === "extlimit"
                  ? await setExtLimit(b.pct)
                  : b.action === "alpacaKeys"
                    ? await setHerAlpacaKeys({ keyId: b.keyId, secret: b.secret, live: b.live })
                    : b.action === "stopTp"
                    ? await setStopTp(b.on)
                    : b.action === "targetStop"
                    ? await setTargetStop(b.on)
                    : b.action === "alpacaKeysClear"
                      ? await clearHerAlpacaKeys(b.slot)
                      : b.action === "alpacaUse"
                        ? await switchHerAlpaca(b.slot)
                  : b.action === "mock"
              ? await setMockPositions(String(b.positions ?? ""), b.order ? String(b.order) : undefined, typeof b.openOrders === "string" ? b.openOrders : undefined, b.noFill === true)
              : { ok: false, error: "Unknown action" };
  return NextResponse.json(r, { status: r.ok ? 200 : 422 });
}
