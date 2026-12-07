// Inverse mirror: pure logic (no I/O), so every rule here is unit-tested.
//
// It watches two symbols in another account (TQQQ and SQQQ) and takes the opposite side in mine. Each
// (symbol, direction) of hers is a "leg" with the shares the mirror bought for it:
//   her long TQQQ grows   -> BUY SQQQ (leg "TQQQ+")     her long TQQQ shrinks  -> SELL that fraction of leg TQQQ+
//   her short TQQQ grows  -> BUY TQQQ (leg "TQQQ-")     her short TQQQ shrinks -> SELL that fraction of leg TQQQ-
// and the same with SQQQ <-> TQQQ swapped. A long/short flip is a close of one leg and an open of the other.
import { etParts, isTradingDay } from "../time";

export const MIRROR_SYMBOLS = ["TQQQ", "SQQQ"] as const;
export type MirrorSymbol = (typeof MIRROR_SYMBOLS)[number];
export const OPPOSITE: Record<MirrorSymbol, MirrorSymbol> = { TQQQ: "SQQQ", SQQQ: "TQQQ" };

export type LegKey = `${MirrorSymbol}${"+" | "-"}`;
export const LEG_KEYS: LegKey[] = ["TQQQ+", "TQQQ-", "SQQQ+", "SQQQ-"];

/** Her signed share counts (negative = short). A symbol that is missing is 0. */
export type Positions = Partial<Record<MirrorSymbol, number>>;
/** Shares the mirror holds for each leg (always >= 0). */
export type Legs = Record<LegKey, number>;
export const emptyLegs = (): Legs => ({ "TQQQ+": 0, "TQQQ-": 0, "SQQQ+": 0, "SQQQ-": 0 });

export interface Intent {
  leg: LegKey;
  side: "BUY" | "SELL";
  /** What the mirror trades (the opposite ETF for her longs, the same ETF for her shorts). */
  symbol: MirrorSymbol;
  /** SELL: shares to sell (from the leg). BUY: null, sized later from the settings and a quote. */
  shares: number | null;
  /** BUY: how many shares she added (used by "match" sizing). */
  herShares: number;
  /** Her symbol, for the log and for "match" sizing. */
  herSymbol: MirrorSymbol;
  why: string;
}

export interface DiffResult {
  intents: Intent[];
  /** Symbols seen for the first time: recorded as her baseline, nothing traded. */
  baselined: MirrorSymbol[];
  /** Things that changed but produce no order (e.g. a sell when the leg holds nothing). */
  notes: string[];
}

/** invert: take the other side of her trades. copy: take the same side. */
export type Direction = "invert" | "copy";

/**
 * The symbol a leg trades. Invert: her long -> the opposite ETF, her short -> the same ETF. Copy: her long ->
 * the same ETF, her short -> the opposite ETF (the same bet without shorting anything in my account).
 */
export const legSymbol = (leg: LegKey, dir: Direction = "invert"): MirrorSymbol => {
  const her = leg.slice(0, 4) as MirrorSymbol;
  const long = leg.endsWith("+");
  return long === (dir === "invert") ? OPPOSITE[her] : her;
};

/** Shares to sell when her side shrinks from prev to now: the same fraction of the leg (all of it at 0). */
export function sellShares(legShares: number, prev: number, now: number): number {
  if (legShares <= 0 || prev <= 0) return 0;
  if (now <= 0) return legShares;
  return Math.min(legShares, Math.round((legShares * (prev - now)) / prev));
}

/**
 * Compare her positions with the last known ones and say what the mirror should do. `prev === null` is the
 * first run: everything becomes the baseline. A symbol missing from `prev` is new: baseline, no trade.
 * Sells come before buys so a flip frees the old leg first.
 */
export function diffPositions(prev: Positions | null, now: Positions, legs: Legs, direction: Direction = "invert"): DiffResult {
  const sells: Intent[] = [];
  const buys: Intent[] = [];
  const baselined: MirrorSymbol[] = [];
  const notes: string[] = [];
  for (const s of MIRROR_SYMBOLS) {
    if (prev === null || !(s in prev)) {
      baselined.push(s);
      continue;
    }
    const p = prev[s] ?? 0;
    const n = now[s] ?? 0;
    if (p === n) continue;
    for (const dir of ["+", "-"] as const) {
      const was = dir === "+" ? Math.max(p, 0) : Math.max(-p, 0);
      const is = dir === "+" ? Math.max(n, 0) : Math.max(-n, 0);
      if (was === is) continue;
      const leg = `${s}${dir}` as LegKey;
      const symbol = legSymbol(leg, direction);
      const what = dir === "+" ? "long" : "short";
      if (is > was) {
        buys.push({ leg, side: "BUY", symbol, shares: null, herShares: is - was, herSymbol: s, why: `her ${what} ${s} ${was} → ${is}` });
      } else {
        const sh = sellShares(legs[leg] ?? 0, was, is);
        if (sh > 0) sells.push({ leg, side: "SELL", symbol, shares: sh, herShares: was - is, herSymbol: s, why: `her ${what} ${s} ${was} → ${is}` });
        else notes.push(`her ${what} ${s} ${was} → ${is}: leg ${leg} holds ${legs[leg] ?? 0} sh, nothing to sell`);
      }
    }
  }
  return { intents: [...sells, ...buys], baselined, notes };
}

// ---- Sizing ----

export type SizingMode = "shares" | "multiplier" | "match" | "fixed_dollars";

export interface SizingConfig {
  mode: SizingMode;
  shares: number;
  ratio: number;
  /** "multiplier": my shares = her added shares × this. */
  multiplier: number;
  fixedDollars: number;
  maxOrderDollars: number;
  maxPositionDollars: number;
}

/**
 * Whole shares to BUY: by the sizing mode, then cut to the per-order and per-ETF caps. 0 means skip.
 * `herPrice` is her fill price (match mode); `held` is what I already hold of the symbol.
 */
export function sizeBuy(c: SizingConfig, ask: number, herShares: number, herPrice: number | null, held: number): { shares: number; why: string } {
  if (!(ask > 0)) return { shares: 0, why: "no ask price" };
  let shares: number;
  if (c.mode === "shares") shares = Math.floor(c.shares);
  else if (c.mode === "multiplier") shares = Math.floor(herShares * c.multiplier + 1e-9);
  else if (c.mode === "match") {
    if (!herPrice || !(herPrice > 0)) return { shares: 0, why: "no fill price of hers to match" };
    shares = Math.floor((herShares * herPrice * c.ratio) / ask);
  } else shares = Math.floor(c.fixedDollars / ask);
  const notes: string[] = [];
  const byOrder = Math.floor(c.maxOrderDollars / ask);
  if (shares > byOrder) {
    shares = byOrder;
    notes.push(`capped at $${c.maxOrderDollars} per order`);
  }
  const room = Math.floor(c.maxPositionDollars / ask) - Math.max(held, 0);
  if (shares > room) {
    shares = Math.max(room, 0);
    notes.push(`capped at $${c.maxPositionDollars} per ETF`);
  }
  shares = Math.max(shares, 0);
  return { shares, why: shares === 0 ? `size rounds to 0${notes.length ? ` (${notes.join(", ")})` : ""}` : notes.join(", ") };
}

// ---- Market hours (America/New_York, whatever the server's own time zone) ----

export type Session = "regular" | "extended" | "closed";

export function marketSession(now: number): Session {
  const p = etParts(now);
  const wd = new Date(`${p.date}T12:00:00Z`).getUTCDay();
  if (wd === 0 || wd === 6 || !isTradingDay(p.date)) return "closed";
  const m = p.minutesOfDay;
  if (m >= 570 && m < 960) return "regular";
  if ((m >= 420 && m < 570) || (m >= 960 && m < 1200)) return "extended";
  return "closed";
}

/** Default extended-hours buffer, %: the furthest from the quote a limit order may fill. */
export const DEFAULT_EXT_LIMIT_PCT = 0.2;

/** Extended-hours limit: BUY at ask × (1 + pct%), SELL at bid × (1 − pct%), rounded to cents. */
export function limitPrice(side: "BUY" | "SELL", bid: number, ask: number, pct = DEFAULT_EXT_LIMIT_PCT): number {
  const f = pct / 100;
  return Math.round((side === "BUY" ? ask * (1 + f) : bid * (1 - f)) * 100) / 100;
}

/** The Schwab order body for one mirror trade. */
export function mirrorOrder(side: "BUY" | "SELL", symbol: MirrorSymbol, shares: number, session: Exclude<Session, "closed">, bid: number, ask: number, pct = DEFAULT_EXT_LIMIT_PCT) {
  const leg = [{ instruction: side, quantity: shares, instrument: { symbol, assetType: "EQUITY" } }];
  return session === "regular"
    ? { orderType: "MARKET", session: "NORMAL", duration: "DAY", orderStrategyType: "SINGLE", orderLegCollection: leg }
    : { orderType: "LIMIT", session: "SEAMLESS", duration: "DAY", orderStrategyType: "SINGLE", price: limitPrice(side, bid, ask, pct).toFixed(2), orderLegCollection: leg };
}

/** Her Alpaca positions → signed share counts for the two symbols (qty is a string, negative for shorts). */
export function parseAlpacaPositions(rows: { symbol?: string; qty?: string | number; side?: string }[]): Positions {
  const out: Positions = {};
  for (const r of rows) {
    const s = String(r.symbol ?? "").toUpperCase();
    if (s !== "TQQQ" && s !== "SQQQ") continue;
    let q = Number(r.qty);
    if (!Number.isFinite(q)) continue;
    if (r.side === "short" && q > 0) q = -q;
    out[s] = q;
  }
  // Missing = 0: both symbols are always reported.
  for (const s of MIRROR_SYMBOLS) out[s] ??= 0;
  return out;
}

// ---- P/L of the mirror's own trades ----

export interface MirrorTrade {
  at: number;
  side: "BUY" | "SELL";
  symbol: MirrorSymbol;
  shares: number;
  /** Fill price estimate: the ask (buy) / bid (sell) when sent, or the limit price in extended hours. */
  price: number;
  dry: boolean;
  leg: LegKey;
  why: string;
  orderId?: string | null;
  /** Her side of it: the fill that triggered this trade (when known) and her ETF's price when mine was sent. */
  herSymbol?: MirrorSymbol;
  herShares?: number;
  herPrice?: number | null;
  herFillAt?: number | null;
  herNow?: number | null;
}

export interface FillDiff {
  /** Seconds from her fill to my order. */
  delaySec: number | null;
  /** How much her ETF moved between her fill and my order, %. */
  herMovePct: number | null;
  /** Same ETF (copy): my price − hers per share. */
  perShare: number | null;
  /** What the delay cost me in $ (negative = it helped). Exact for the same ETF, estimated for the opposite one. */
  lagCost: number | null;
  estimated: boolean;
}

/**
 * Compare one of my trades with the fill of hers that triggered it. For the same ETF the cost is the price
 * difference; for the opposite ETF (inverse pair) it is estimated as her ETF's move, reversed, on my notional.
 */
export function fillDiff(t: MirrorTrade): FillDiff {
  const out: FillDiff = { delaySec: null, herMovePct: null, perShare: null, lagCost: null, estimated: false };
  if (t.herFillAt) out.delaySec = Math.max(0, Math.round((t.at - t.herFillAt) / 100) / 10);
  const hp = t.herPrice ?? null;
  if (!hp || !(hp > 0)) return out;
  const sign = t.side === "BUY" ? 1 : -1;
  if (t.herSymbol === t.symbol) {
    out.perShare = Math.round((t.price - hp) * 10000) / 10000;
    out.lagCost = Math.round(sign * (t.price - hp) * t.shares * 100) / 100;
    out.herMovePct = Math.round(((t.price - hp) / hp) * 10000) / 100;
    return out;
  }
  if (t.herNow && t.herNow > 0) {
    out.herMovePct = Math.round(((t.herNow - hp) / hp) * 10000) / 100;
    // The opposite ETF moves roughly the other way: my price drifted by about −herMove.
    out.lagCost = Math.round(sign * -(out.herMovePct / 100) * t.price * t.shares * 100) / 100;
    out.estimated = true;
  }
  return out;
}

/**
 * Her P/L today on TQQQ / SQQQ alone: what she held at the open (now minus today's fills) from the previous
 * close, today's fills from their prices, all marked at `last`.
 */
export function herSymbolsPnl(
  now: Positions,
  fillsToday: { side: string; qty: number; symbol: string; price: number }[],
  last: Partial<Record<MirrorSymbol, number>>,
  prevClose: Partial<Record<MirrorSymbol, number | null>>,
): number {
  let pl = 0;
  for (const sym of MIRROR_SYMBOLS) {
    const fills = fillsToday.filter((f) => f.symbol === sym);
    const q = (f: { side: string; qty: number }) => (f.side.toLowerCase() === "buy" ? f.qty : -f.qty);
    const end = now[sym] ?? 0;
    const start = end - fills.reduce((n, f) => n + q(f), 0);
    const cash = -fills.reduce((n, f) => n + q(f) * f.price, 0);
    const mark = last[sym] ?? fills[fills.length - 1]?.price ?? 0;
    const base = prevClose[sym] ?? mark;
    pl += end * mark - start * base + cash;
  }
  return Math.round(pl * 100) / 100;
}

/**
 * P/L since `since` of the shares the mirror traded: shares held at `since` count from the previous close,
 * shares traded after it from their trade price, everything marked at `last`.
 */
export function pnlSince(trades: MirrorTrade[], since: number, last: Partial<Record<MirrorSymbol, number>>, prevClose: Partial<Record<MirrorSymbol, number | null>>): number {
  let pl = 0;
  for (const sym of MIRROR_SYMBOLS) {
    const mine = trades.filter((t) => t.symbol === sym).sort((a, b) => a.at - b.at);
    let qty = 0;
    let cash = 0;
    let start = 0;
    for (const t of mine) {
      const q = t.side === "BUY" ? t.shares : -t.shares;
      if (t.at < since) start += q;
      else cash -= q * t.price;
      qty += q;
    }
    const px = last[sym];
    if (!qty && !start && !cash) continue;
    const mark = px ?? mine[mine.length - 1].price;
    const base = prevClose[sym] ?? mark;
    pl += qty * mark - start * base + cash;
  }
  return Math.round(pl * 100) / 100;
}
