// Route check (signed-in only): reads Schwab once from Vercel and once through the Railway relay and reports
// each answer's status and time (never the data). ?alert=1 also sends a test phone alert.
import { NextResponse, type NextRequest } from "next/server";
import { alert, alertsConfigured } from "@/lib/alerts";
import { SCHWAB_API } from "@/lib/schwab/readonly";
import { isFirewallBlock, routeOrder, schwabFetchVia, type SchwabRoute } from "@/lib/schwab/net";
import { getAccessToken } from "@/lib/schwab/tokens";

export const dynamic = "force-dynamic";

export async function GET(req: NextRequest) {
  const token = await getAccessToken();
  const check = async (route: SchwabRoute) => {
    const t0 = Date.now();
    try {
      const r = await schwabFetchVia(route, `${SCHWAB_API}/trader/v1/accounts/accountNumbers`, { method: "GET", headers: { Authorization: `Bearer ${token}`, Accept: "application/json" }, timeoutMs: 10_000 });
      const ms = Date.now() - t0;
      return isFirewallBlock(r.status, r.text) ? `BLOCKED by Schwab's firewall (${ms} ms)` : r.ok ? `ok (${ms} ms)` : `Schwab answered ${r.status} (${ms} ms)`;
    } catch (e) {
      const err = e as Error & { cause?: { message?: string; cause?: { message?: string } } };
      return `failed: ${err.cause?.cause?.message ?? err.cause?.message ?? err.message}`;
    }
  };
  const relaySet = !!process.env.SCHWAB_RELAY_URL?.trim();
  const order = routeOrder(relaySet ? "set" : undefined, process.env.SCHWAB_ROUTE?.trim());
  const out: Record<string, unknown> = {
    order: order.map((r) => (r === "direct" ? "Vercel" : "Railway relay")).join(" → then "),
    vercel: await check("direct"),
    railwayRelay: relaySet ? await check("relay") : "not set up (SCHWAB_RELAY_URL)",
  };
  if (req.nextUrl.searchParams.get("alert") === "1") {
    out.alert = !alertsConfigured()
      ? "not set up (ALERT_NTFY_URL)"
      : (await alert(`test-${Date.now()}`, "Test alert", "Mirror alerts are working.", { throttleMs: 1000 }))
        ? "sent"
        : "couldn't send";
  }
  return NextResponse.json(out);
}
