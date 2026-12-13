// Read-only client for her Alpaca account (paper or live): positions and fills. Never places anything.
import "server-only";
import { kv } from "../kv";
import type { MirrorConfig } from "./config";
import { parseAlpacaPositions, projectPositions, type HerOpenOrder, type Positions } from "./logic";

export interface AlpacaFill {
  id: string;
  transaction_time: string;
  symbol: string;
  side: string;
  qty: string;
  price: string;
  order_id?: string;
}

async function alpacaGet<T>(c: MirrorConfig, path: string): Promise<T> {
  if (process.env.MIRROR_ALPACA_MOCK === "1") return (await mockAlpaca(path)) as T;
  const res = await fetch(c.alpacaBase + path, {
    headers: { "APCA-API-KEY-ID": c.alpacaKeyId, "APCA-API-SECRET-KEY": c.alpacaSecret, Accept: "application/json" },
    cache: "no-store",
    signal: AbortSignal.timeout(10_000),
  });
  if (!res.ok) throw new Error(`Alpaca ${res.status} on ${path.split("?")[0]}${res.status === 401 || res.status === 403 ? ` (check A-book ${c.alpacaLive ? "live" : "paper"} Alpaca keys)` : ""}`);
  return (await res.json()) as T;
}

/** Her TQQQ / SQQQ positions (signed; missing = 0), plus each one's current price from Alpaca. */
/** Her open position per symbol: average entry, current price and open P/L (signed, so a short gains when the price falls). */
export type HerDetail = Record<string, { qty: number; avg: number; price: number; pl: number }>;

export async function herPositions(c: MirrorConfig, symbols: string[]): Promise<{ positions: Positions; prices: Record<string, number>; detail: HerDetail }> {
  const rows = await alpacaGet<{ symbol?: string; qty?: string; side?: string; current_price?: string; avg_entry_price?: string; unrealized_pl?: string }[]>(c, "/v2/positions");
  const prices: Record<string, number> = {};
  const detail: HerDetail = {};
  for (const r of rows) {
    const p = Number(r.current_price);
    if (!r.symbol || !Number.isFinite(p)) continue;
    const sym = r.symbol.toUpperCase();
    prices[sym] = p;
    const avg = Number(r.avg_entry_price);
    const q = Math.abs(Number(r.qty));
    const qty = r.side === "short" || Number(r.qty) < 0 ? -q : q;
    if (!symbols.includes(sym) || !Number.isFinite(avg) || !qty) continue;
    const pl = Number(r.unrealized_pl);
    detail[sym] = { qty, avg, price: p, pl: Number.isFinite(pl) ? pl : Math.round((p - avg) * qty * 100) / 100 };
  }
  return { positions: parseAlpacaPositions(rows, symbols), prices, detail };
}

/** Her open orders (new, partly filled, …) in these symbols. */
export async function herOpenOrders(c: MirrorConfig, symbols: string[]): Promise<HerOpenOrder[]> {
  // Not nested: an OCO's stop and limit halves come back as orders of their own.
  const rows = await alpacaGet<{ id?: string; symbol?: string; side?: string; qty?: string; filled_qty?: string; type?: string; order_type?: string; stop_price?: string | null }[]>(c, "/v2/orders?status=open&limit=500");
  return rows
    .map((r) => {
      const stop = Number(r.stop_price);
      return { id: String(r.id ?? ""), symbol: String(r.symbol ?? "").toUpperCase(), side: String(r.side ?? ""), qty: Number(r.qty) || 0, filled: Number(r.filled_qty) || 0, type: String(r.type ?? r.order_type ?? ""), stop: Number.isFinite(stop) && stop > 0 ? stop : null };
    })
    .filter((o) => symbols.includes(o.symbol));
}

/**
 * Her positions as the mirror follows them: each order that has started filling counts in full (see
 * projectPositions), so her one order is one trade of mine, and a closing order closes me on its first piece.
 * `actual` is what she holds right now; `filling` names the orders counted ahead.
 */
export async function herTarget(c: MirrorConfig, symbols: string[]): Promise<{ positions: Positions; actual: Positions; prices: Record<string, number>; filling: string[]; orders: HerOpenOrder[] }> {
  // Positions first, then orders: if a fill lands in between, the order looks further along than the position
  // and she reads a little short (a later check catches up), never long.
  const pos = await herPositions(c, symbols);
  const orders = await herOpenOrders(c, symbols);
  const p = projectPositions(pos.positions, orders, symbols);
  return { positions: p.positions, actual: pos.positions, prices: pos.prices, filling: p.filling, orders };
}

/**
 * Her fills in the authorized symbols after `after` (ISO time), oldest first. Alpaca returns at most 100 per page
 * (partial fills each count), so this follows the pages: up to `maxPages` × 100 fills.
 */
export async function herFills(c: MirrorConfig, after: string | null, symbols: string[], maxPages = 30): Promise<AlpacaFill[]> {
  const all: AlpacaFill[] = [];
  let token: string | null = null;
  for (let page = 0; page < maxPages; page++) {
    const q = new URLSearchParams({ direction: "asc", page_size: "100" });
    if (after) q.set("after", after);
    if (token) q.set("page_token", token);
    const rows = await alpacaGet<AlpacaFill[]>(c, `/v2/account/activities/FILL?${q}`);
    all.push(...rows);
    if (rows.length < 100) break;
    const next = rows[rows.length - 1]?.id ?? null;
    if (!next || next === token) break;
    token = next;
  }
  const seen = new Set<string>();
  return all.filter((f) => symbols.includes(f.symbol) && !seen.has(f.id) && (seen.add(f.id), true));
}

/** Her account today: equity now and at the last close (Alpaca's last_equity). */
export async function herAccount(c: MirrorConfig): Promise<{ equity: number; lastEquity: number }> {
  const a = await alpacaGet<{ equity?: string; last_equity?: string }>(c, "/v2/account");
  return { equity: Number(a.equity), lastEquity: Number(a.last_equity) };
}

export interface HerHistory {
  timestamp: number[];
  equity: (number | null)[];
  profit_loss: (number | null)[];
  base_value?: number;
}

/** Her portfolio history (Alpaca): e.g. period 1D / timeframe 1Min for today's curve, 1M / 1D for the week. */
export async function herHistory(c: MirrorConfig, period: string, timeframe: string): Promise<HerHistory> {
  const q = new URLSearchParams({ period, timeframe });
  if (timeframe !== "1D") {
    q.set("intraday_reporting", "extended_hours");
    q.set("pnl_reset", "per_day");
  }
  return alpacaGet<HerHistory>(c, `/v2/account/portfolio/history?${q}`);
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
        const price = symbol === "TQQQ" ? 80 : symbol === "SQQQ" ? 20 : 100;
        const avg = price * 0.995;
        return { symbol, qty, side: Number(qty) < 0 ? "short" : "long", current_price: String(price), avg_entry_price: String(avg), unrealized_pl: String(Math.round((price - avg) * Number(qty) * 100) / 100) };
      });
  }
  if (path.startsWith("/v2/account/portfolio/history")) {
    const now = Math.floor(Date.now() / 1000);
    if (path.includes("timeframe=1D")) return { timestamp: [now - 10 * 86400, now - 3 * 86400, now], equity: [100000, 100400, 100650], profit_loss: [0, 400, 250], base_value: 100000 };
    const ts = Array.from({ length: 30 }, (_, i) => now - (29 - i) * 300);
    return { timestamp: ts, equity: ts.map((_, i) => 100400 + i * 8), profit_loss: ts.map((_, i) => i * 8 - 20), base_value: 100400 };
  }
  if (path.startsWith("/v2/account/activities/FILL")) {
    const after = new URLSearchParams(path.split("?")[1]).get("after");
    const all = ((await kv().get<AlpacaFill[]>("mirror:mock:fills")) ?? []) as AlpacaFill[];
    return all.filter((f) => !after || f.transaction_time > after);
  }
  if (path.startsWith("/v2/orders")) return ((await kv().get<unknown[]>("mirror:mock:orders")) ?? []) as unknown[];
  if (path === "/v2/account") return { equity: "100650", last_equity: "100400" };
  return [];
}
