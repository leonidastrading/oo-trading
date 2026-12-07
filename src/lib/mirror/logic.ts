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

/** The symbol a leg trades: her long -> the opposite ETF; her short -> the same ETF. */
export const legSymbol = (leg: LegKey): MirrorSymbol => {
  const her = leg.slice(0, 4) as MirrorSymbol;
  return leg.endsWith("+") ? OPPOSITE[her] : her;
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
export function diffPositions(prev: Positions | null, now: Positions, legs: Legs): DiffResult {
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
      const symbol = legSymbol(leg);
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

export type SizingMode = "shares" | "match" | "fixed_dollars";

export interface SizingConfig {
  mode: SizingMode;
  shares: number;
  ratio: number;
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

/** Extended-hours limit: BUY at ask × 1.005, SELL at bid × 0.995, rounded to cents. */
export function limitPrice(side: "BUY" | "SELL", bid: number, ask: number): number {
  return Math.round((side === "BUY" ? ask * 1.005 : bid * 0.995) * 100) / 100;
}

/** The Schwab order body for one mirror trade. */
export function mirrorOrder(side: "BUY" | "SELL", symbol: MirrorSymbol, shares: number, session: Exclude<Session, "closed">, bid: number, ask: number) {
  const leg = [{ instruction: side, quantity: shares, instrument: { symbol, assetType: "EQUITY" } }];
  return session === "regular"
    ? { orderType: "MARKET", session: "NORMAL", duration: "DAY", orderStrategyType: "SINGLE", orderLegCollection: leg }
    : { orderType: "LIMIT", session: "SEAMLESS", duration: "DAY", orderStrategyType: "SINGLE", price: limitPrice(side, bid, ask).toFixed(2), orderLegCollection: leg };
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
