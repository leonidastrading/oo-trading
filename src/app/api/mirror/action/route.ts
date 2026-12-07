import { NextResponse, type NextRequest } from "next/server";
import { requireKv } from "@/lib/apiGuard";
import { approvePending, rejectPending, setLegShares, setMirrorMode, setMockPositions } from "@/lib/mirror/engine";

export const dynamic = "force-dynamic";

/** Dashboard actions: mode, approve / reject a queued trade, correct the leg share counts. */
export async function POST(req: NextRequest) {
  const missing = requireKv();
  if (missing) return missing;
  const b = (await req.json().catch(() => null)) as { action?: string; mode?: string; id?: string; legs?: Record<string, unknown>; positions?: string } | null;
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
            : b.action === "mock"
              ? await setMockPositions(String(b.positions ?? ""))
              : { ok: false, error: "Unknown action" };
  return NextResponse.json(r, { status: r.ok ? 200 : 422 });
}
