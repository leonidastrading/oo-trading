// Read-only client for her Alpaca (paper) account: positions and fills. Never places anything.
import "server-only";
import { kv } from "../kv";
import type { MirrorConfig } from "./config";
import { parseAlpacaPositions, type Positions } from "./logic";

export interface AlpacaFill {
  id: string;
  transaction_time: string;
  symbol: string;
  side: string;
  qty: string;
  price: string;
}

async function alpacaGet<T>(c: MirrorConfig, path: string): Promise<T> {
  if (process.env.MIRROR_ALPACA_MOCK === "1") return (await mockAlpaca(path)) as T;
  const res = await fetch(c.alpacaBase + path, {
    headers: { "APCA-API-KEY-ID": c.alpacaKeyId, "APCA-API-SECRET-KEY": c.alpacaSecret, Accept: "application/json" },
    cache: "no-store",
    signal: AbortSignal.timeout(10_000),
  });
  if (!res.ok) throw new Error(`Alpaca ${res.status} on ${path.split("?")[0]}${res.status === 401 || res.status === 403 ? " (check ALPACA_KEY_ID / ALPACA_SECRET_KEY)" : ""}`);
  return (await res.json()) as T;
}

/** Her TQQQ / SQQQ positions (signed; missing = 0), plus each one's current price from Alpaca. */
export async function herPositions(c: MirrorConfig): Promise<{ positions: Positions; prices: Record<string, number> }> {
  const rows = await alpacaGet<{ symbol?: string; qty?: string; side?: string; current_price?: string }[]>(c, "/v2/positions");
  const prices: Record<string, number> = {};
  for (const r of rows) {
    const p = Number(r.current_price);
    if (r.symbol && Number.isFinite(p)) prices[r.symbol.toUpperCase()] = p;
  }
  return { positions: parseAlpacaPositions(rows), prices };
}

/** Her TQQQ / SQQQ fills after `after` (ISO time), oldest first, up to 100. */
export async function herFills(c: MirrorConfig, after: string | null): Promise<AlpacaFill[]> {
  const q = new URLSearchParams({ direction: "asc", page_size: "100" });
  if (after) q.set("after", after);
  const rows = await alpacaGet<AlpacaFill[]>(c, `/v2/account/activities/FILL?${q}`);
  return rows.filter((f) => f.symbol === "TQQQ" || f.symbol === "SQQQ");
}

// ---- Local test double (MIRROR_ALPACA_MOCK=1): her positions come from the store key mirror:mock:positions,
// e.g. "TQQQ:100,SQQQ:-20", so a test can change them between polls. Never used in production.
async function mockAlpaca(path: string): Promise<unknown> {
  if (path.startsWith("/v2/positions")) {
    return String((await kv().get<string>("mirror:mock:positions")) ?? "")
      .split(",")
      .filter(Boolean)
      .map((p) => {
        const [symbol, qty] = p.split(":");
        return { symbol, qty, side: Number(qty) < 0 ? "short" : "long", current_price: symbol === "TQQQ" ? "80" : "20" };
      });
  }
  return [];
}
