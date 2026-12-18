// Mirror: pure logic (no I/O), so every rule here is unit-tested.
//
// It watches the authorized tickers in another account and copies or inverts her changes in mine, always in the
// same ticker she trades, so the two results compare directly. Each (symbol, direction) of hers is a "leg"
// holding the shares the mirror traded for it. Invert:
//   her long TQQQ grows   -> SELL_SHORT TQQQ (leg "TQQQ+")   shrinks -> BUY_TO_COVER that fraction of leg TQQQ+
//   her short TQQQ grows  -> BUY TQQQ (leg "TQQQ-")          shrinks -> SELL that fraction of leg TQQQ-
// Copy: her long X -> BUY X, her short X -> SELL_SHORT X.
import { etParts, isTradingDay } from "../time";

/** The authorized tickers. `opposite` is always empty now: the mirror trades her ticker, short or long. */
export interface Universe {
  entries: string[];
  symbols: string[];
  opposite: Record<string, string>;
}
export const DEFAULT_TICKERS = ["TQQQ", "SQQQ"];
const SYM = /^[A-Z][A-Z0-9.]{0,9}$/;

/** Parse entries like "AAPL" (or an old "TQQQ/SQQQ" pair, taken as its two tickers). Throws a readable error. */
export function parseUniverse(entries: string[]): Universe {
  const u: Universe = { entries: [], symbols: [], opposite: {} };
  for (const raw of entries) {
    const parts = raw.toUpperCase().replace(/\s+/g, "").split("/").filter(Boolean);
    if (parts.length < 1 || parts.length > 2) throw new Error(`"${raw}": use one ticker (AAPL)`);
    for (const p of parts) {
      if (!SYM.test(p)) throw new Error(`"${p}" isn't a valid ticker`);
      if (u.symbols.includes(p)) throw new Error(`${p} is listed twice`);
    }
    if (parts.length === 2 && parts[0] === parts[1]) throw new Error(`${parts[0]} is listed twice`);
    u.symbols.push(...parts);
    u.entries.push(...parts);
  }
  if (u.symbols.length > 30) throw new Error("At most 30 tickers");
  return u;
}

export type LegKey = string; // e.g. "TQQQ+" (her long TQQQ) or "TQQQ-" (her short TQQQ)
export const legKeys = (u: Universe): LegKey[] => u.symbols.flatMap((s) => [`${s}+`, `${s}-`]);
export const legHer = (leg: LegKey) => leg.slice(0, -1);

/** Her signed share counts (negative = short). A symbol that is missing is 0. */
export type Positions = Record<string, number>;
/** Shares the mirror holds for each leg (always >= 0; missing = 0). */
export type Legs = Record<LegKey, number>;
export const emptyLegs = (): Legs => ({});

/** Schwab equity instructions the mirror uses. */
export type Instruction = "BUY" | "SELL" | "SELL_SHORT" | "BUY_TO_COVER";
export const isBuyish = (i: Instruction) => i === "BUY" || i === "BUY_TO_COVER";

export interface Intent {
  leg: LegKey;
  side: Instruction;
  /** true = adds to the leg (BUY / SELL_SHORT); false = takes off it (SELL / BUY_TO_COVER). */
  open: boolean;
  /** The leg is a short position in my account. */
  short: boolean;
  /** What the mirror trades. */
  symbol: string;
  /** SELL: shares to sell (from the leg). BUY: null, sized later from the settings and a quote. */
  shares: number | null;
  /** BUY: how many shares she added (used by "match" / "multiplier" sizing). */
  herShares: number;
  /** Her symbol, for the log and for sizing. */
  herSymbol: string;
  why: string;
  /** Opening only: how many new orders of hers are behind it (0 = more pieces of an order already mirrored). */
  adds?: number;
  /** Opening, "multiplier" sizing: shares owed from her orders' running totals (set when her fills are known). */
  multShares?: number | null;
  /** Her side of the ticker before and after this change. */
  was?: number;
  is?: number;
  /** Opening: buy exactly this many shares (proportional sizing), still cut to the $ caps. */
  fixedShares?: number;
  /** Opening a fresh position: once filled, remember her lot so later changes size proportionally. */
  entry?: { order: string | null; herLot: number; at?: number; orders?: string[] };
}

export interface DiffResult {
  intents: Intent[];
  /** Symbols seen for the first time: recorded as her baseline, nothing traded. */
  baselined: string[];
  /** Things that changed but produce no order (e.g. a sell when the leg holds nothing). */
  notes: string[];
}

/** invert: take the other side of her trades. copy: take the same side. */
export type Direction = "invert" | "copy";

/**
 * What a leg holds in my account, always in her ticker. Invert: her long -> short it, her short -> long it.
 * Copy: her long -> long, her short -> short.
 */
export function legTarget(leg: LegKey, dir: Direction, u: Universe): { symbol: string; short: boolean } {
  void u;
  const her = legHer(leg);
  const long = leg.endsWith("+");
  return { symbol: her, short: long === (dir === "invert") };
}

/**
 * What a leg held under the old pair rule (TQQQ/SQQQ: invert her long TQQQ -> long SQQQ), for moving the
 * mirror's counts to same-ticker trading. `pairs` maps each paired ticker to its partner.
 */
export function oldPairTarget(leg: LegKey, dir: Direction, pairs: Record<string, string>): { symbol: string; short: boolean } {
  const her = legHer(leg);
  const long = leg.endsWith("+");
  if (long !== (dir === "invert")) return { symbol: her, short: false };
  const opp = pairs[her];
  return opp ? { symbol: opp, short: false } : { symbol: her, short: true };
}
export const legSymbol = (leg: LegKey, dir: Direction, u: Universe): string => legTarget(leg, dir, u).symbol;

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
export function diffPositions(prev: Positions | null, now: Positions, legs: Legs, direction: Direction, u: Universe): DiffResult {
  const sells: Intent[] = [];
  const buys: Intent[] = [];
  const baselined: string[] = [];
  const notes: string[] = [];
  for (const s of u.symbols) {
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
      const leg = `${s}${dir}`;
      const { symbol, short } = legTarget(leg, direction, u);
      const what = dir === "+" ? "long" : "short";
      const why = `A-book ${what} ${s} ${was} → ${is}`;
      if (is > was) {
        buys.push({ leg, side: short ? "SELL_SHORT" : "BUY", open: true, short, symbol, shares: null, herShares: is - was, herSymbol: s, why, was, is });
      } else {
        const sh = sellShares(legs[leg] ?? 0, was, is);
        if (sh > 0) sells.push({ leg, side: short ? "BUY_TO_COVER" : "SELL", open: false, short, symbol, shares: sh, herShares: was - is, herSymbol: s, why, was, is });
        else if (!(legs[leg] > 0)) notes.push(`${why}: leg ${leg} holds ${legs[leg] ?? 0} sh, nothing to sell`);
        // A small trim can round to 0 here; proportional sizing (below) still gets to look at it.
        else sells.push({ leg, side: short ? "BUY_TO_COVER" : "SELL", open: false, short, symbol, shares: 0, herShares: was - is, herSymbol: s, why, was, is });
      }
    }
  }
  return { intents: [...sells, ...buys], baselined, notes };
}

/**
 * Legs still holding shares although her side of that ticker is now flat (a close that was skipped earlier: order
 * limit, Schwab error, market closed). Each comes back as a close of everything the leg holds, so the mirror
 * catches up on a later poll instead of leaving the position open.
 */
export function strandedLegs(now: Positions, legs: Legs, direction: Direction, u: Universe): Intent[] {
  const out: Intent[] = [];
  for (const s of u.symbols) {
    if (!(s in now)) continue;
    const n = now[s] ?? 0;
    for (const dir of ["+", "-"] as const) {
      const leg = `${s}${dir}`;
      const held = legs[leg] ?? 0;
      if (!(held > 0) || (dir === "+" ? n > 0 : n < 0)) continue;
      const { symbol, short } = legTarget(leg, direction, u);
      out.push({ leg, side: short ? "BUY_TO_COVER" : "SELL", open: false, short, symbol, shares: held, herShares: 0, herSymbol: s, why: `A-book ${dir === "+" ? "long" : "short"} ${s} is closed: closing what's left` });
    }
  }
  return out;
}

// ---- Proportional sizing ("N shares" / "$ per add") ----

/** A mirror position opened from flat: her lot then (her shares once her entry order filled) and my shares for it. */
export interface LegEntry {
  order: string | null;
  herLot: number;
  mine: number;
  /** When her entry started (her first fill), and every order of hers counted as part of the entry. */
  at?: number;
  orders?: string[];
  /** Her entry fills counted so far (fill id → shares): her lot is at least their sum. */
  lot?: Record<string, number>;
  /** The largest position she has held on this side since the entry (from her positions, incl. what her
   * orders still have to fill). Her lot never counts as more than this. */
  peak?: number;
}

/**
 * Her entry lot as used for sizing: never more than the most she actually held on that side since the entry.
 * Fills and positions report at different moments, so counting fills can take a fill that closed her other
 * side as part of this entry (her flips); her positions can't.
 */
export const lotOf = (e: LegEntry) => (e.peak !== undefined && e.peak > 0 ? Math.min(e.herLot, e.peak) : e.herLot);

/** Orders of hers that start filling within this long of her first entry fill count as one entry (fast clicks). */
export const ENTRY_MERGE_MS = 10_000;

/** One of her orders behind new opening fills: its id and its first fill time (ms). */
export interface HerOrderSeen {
  id: string;
  at: number;
}

export type LegStep =
  /** Her side went from flat to a position: open as the sizing says, then remember the entry. */
  | { kind: "open" }
  /** More fills of her entry order(s): her lot is bigger, my size stays. */
  | { kind: "grow"; herLot: number; orders: string[] }
  /** Buy (+) or sell (−) this many to stay in proportion; 0 = nothing. */
  | { kind: "trade"; delta: number; target: number };

/**
 * Keep my leg in proportion to her side: target = round(her shares × my entry shares ÷ her entry lot). Trims and
 * re-adds of hers even out instead of drifting, and late pieces of her entry order don't add shares.
 * `orders` are her orders behind the new opening fills (empty when the fills aren't reported yet). Orders that start
 * within ENTRY_MERGE_MS of her first entry fill are part of the entry, so two fast clicks size like one order.
 */
export function proportionalStep(was: number, is: number, held: number, entry: LegEntry | undefined, orders: HerOrderSeen[]): LegStep {
  if (is <= 0) return { kind: "trade", delta: -held, target: 0 };
  if (!entry || !(held > 0) || was <= 0) {
    if (is > was) return { kind: "open" };
    const target = Math.max(held - sellShares(held, was, is), 0);
    return { kind: "trade", delta: target - held, target };
  }
  if (is > was && orders.length > 0) {
    const known = new Set([...(entry.orders ?? []), ...(entry.order ? [entry.order] : [])]);
    // An entry whose fill wasn't reported yet adopts the first order that shows up.
    const adopt = known.size === 0 && new Set(orders.map((o) => o.id)).size === 1;
    const inEntry = (o: HerOrderSeen) => known.has(o.id) || adopt || (entry.at !== undefined && o.at - entry.at <= ENTRY_MERGE_MS);
    if (orders.every(inEntry)) return { kind: "grow", herLot: is, orders: [...new Set([...known, ...orders.map((o) => o.id)])] };
  }
  const target = Math.max(Math.round((is * entry.mine) / lotOf(entry)), 0);
  return { kind: "trade", delta: target - held, target };
}

/**
 * What a leg should hold right now, from her current position alone (the check that runs on every poll):
 * 0 when her side is flat; with proportional sizing, round(her shares × my entry shares ÷ her entry lot), or
 * "open" when she holds that side and the mirror has nothing yet. null = no opinion (other sizing modes).
 * A leg holding shares without a recorded entry takes its current size as the entry (`bootstrap`).
 */
/** My shares for her side at "her shares × ratio" (rounded down to whole shares). */
export const multTarget = (herSide: number, ratio: number) => (herSide > 0 ? Math.floor(herSide * ratio + 1e-9) : 0);

export function legShouldHold(
  leg: LegKey,
  herPos: number,
  held: number,
  entry: LegEntry | undefined,
  proportional: boolean,
  ratio?: number,
): { herSide: number; target: number | "open" | null; bootstrap?: LegEntry } {
  const herSide = leg.endsWith("+") ? Math.max(herPos, 0) : Math.max(-herPos, 0);
  if (herSide === 0) return { herSide, target: 0 };
  // "Her shares × N": a fixed target, so extra shares from any earlier slip get trimmed and nothing piles up.
  if (ratio !== undefined && ratio > 0) return { herSide, target: multTarget(herSide, ratio) };
  if (!proportional) return { herSide, target: null };
  if (entry && held > 0) return { herSide, target: Math.max(Math.round((herSide * entry.mine) / lotOf(entry)), 0) };
  if (held > 0) return { herSide, target: held, bootstrap: { order: null, herLot: herSide, mine: held } };
  return { herSide, target: "open" };
}

// ---- My orders' outcome ----

const DONE = new Set(["FILLED", "CANCELED", "REJECTED", "EXPIRED"]);

/** From Schwab's order status: is it done, and how many of the shares sent never filled. */
export function orderOutcome(status: string | undefined, sent: number, filled: number | undefined): { done: boolean; unfilled: number } {
  const st = (status ?? "").toUpperCase();
  if (!DONE.has(st)) return { done: false, unfilled: 0 };
  if (st === "FILLED") return { done: true, unfilled: 0 };
  return { done: true, unfilled: Math.max(sent - Math.max(filled ?? 0, 0), 0) };
}

// ---- Points (P/L per share) ----

export interface PtFill {
  at: number;
  symbol: string;
  buy: boolean;
  qty: number;
  price: number;
}
export interface PricePoint {
  t: number;
  p: number;
}

/**
 * Points collected over time: each trade's P/L divided by its size (the most shares held in it), so a 1,040-share
 * trade and a 1-share trade compare directly. Realized points from exits plus open points marked at the latest
 * price (1-minute bar closes, fills, and `endPrices` at `end`). Positions are assumed flat before the first fill.
 */
export function pointsCurve(fills: PtFill[], prices: Record<string, PricePoint[]>, end: number, endPrices: Record<string, number> = {}): { t: number; pts: number }[] {
  const fs = fills.filter((f) => f.qty > 0 && f.price > 0).sort((a, b) => a.at - b.at);
  if (!fs.length) return [];
  const start = fs[0].at;
  const times = new Set<number>(fs.map((f) => f.at));
  for (const sym of new Set(fs.map((f) => f.symbol))) for (const pp of prices[sym] ?? []) if (pp.t > start && pp.t < end) times.add(pp.t);
  times.add(end);
  const st = new Map<string, { qty: number; avg: number; lot: number; realized: number; px: number }>();
  const get = (sym: string) => st.get(sym) ?? (st.set(sym, { qty: 0, avg: 0, lot: 0, realized: 0, px: 0 }), st.get(sym)!);
  const cursor: Record<string, number> = {};
  let fi = 0;
  const out: { t: number; pts: number }[] = [];
  for (const t of [...times].sort((a, b) => a - b)) {
    // Prices up to t.
    for (const [sym, s] of st) {
      const pp = prices[sym] ?? [];
      let i = cursor[sym] ?? 0;
      while (i < pp.length && pp[i].t <= t) s.px = pp[i++].p;
      cursor[sym] = i;
    }
    while (fi < fs.length && fs[fi].at <= t) {
      const f = fs[fi++];
      const s = get(f.symbol);
      const pp = prices[f.symbol] ?? [];
      let i = cursor[f.symbol] ?? 0;
      while (i < pp.length && pp[i].t <= t) i++;
      cursor[f.symbol] = i;
      const d = f.buy ? f.qty : -f.qty;
      if (s.qty === 0 || Math.sign(d) === Math.sign(s.qty)) {
        s.avg = (s.avg * Math.abs(s.qty) + f.price * f.qty) / (Math.abs(s.qty) + f.qty);
        s.qty += d;
      } else {
        const closed = Math.min(Math.abs(d), Math.abs(s.qty));
        if (s.lot > 0) s.realized += ((f.price - s.avg) * closed * Math.sign(s.qty)) / s.lot;
        const rest = Math.abs(d) - closed;
        s.qty += Math.sign(d) * closed;
        if (s.qty === 0) s.lot = 0;
        if (rest > 0) {
          // Flipped: the rest opens a new trade.
          s.qty = Math.sign(d) * rest;
          s.avg = f.price;
        }
      }
      if (s.qty === 0) s.avg = 0;
      s.lot = Math.max(s.lot, Math.abs(s.qty));
      s.px = f.price;
    }
    if (t === end) for (const [sym, s] of st) if (endPrices[sym] > 0) s.px = endPrices[sym];
    let total = 0;
    for (const s of st.values()) total += s.realized + (s.qty && s.lot ? ((s.px - s.avg) * s.qty) / s.lot : 0);
    out.push({ t, pts: Math.round(total * 10_000) / 10_000 });
  }
  return out;
}

/**
 * Dollar P/L through the day from fills alone: shares held at the open marked from the previous close, plus each
 * fill marked from its price, all at 1-minute closes (and `endPrices` at `end`). It never mixes a position read
 * with a fills read taken at another moment, so a fresh trade can't make the line jump.
 */
export function dollarCurve(
  fills: PtFill[],
  prices: Record<string, PricePoint[]>,
  end: number,
  endPrices: Record<string, number> = {},
  start: Positions = {},
  prevClose: Record<string, number | null> = {},
  from: number | null = null,
): { t: number; pl: number }[] {
  const fs = fills.filter((f) => f.qty > 0 && f.price > 0).sort((a, b) => a.at - b.at);
  const held = Object.keys(start).filter((s) => start[s]);
  if (!fs.length && !held.length) return [];
  const syms = [...new Set([...fs.map((f) => f.symbol), ...held])];
  const t0 = held.length && from !== null ? Math.min(from, fs[0]?.at ?? from) : (fs[0]?.at ?? from ?? end);
  const times = new Set<number>(fs.map((f) => f.at));
  for (const sym of syms) for (const pp of prices[sym] ?? []) if (pp.t > t0 && pp.t < end) times.add(pp.t);
  times.add(end);
  const px: Record<string, number> = {};
  const qty: Record<string, number> = {};
  const cash: Record<string, number> = {};
  const cursor: Record<string, number> = {};
  for (const sym of held) px[sym] = prevClose[sym] ?? prices[sym]?.[0]?.p ?? 0;
  let fi = 0;
  const out: { t: number; pl: number }[] = [];
  for (const t of [...times].sort((a, b) => a - b)) {
    for (const sym of syms) {
      const pp = prices[sym] ?? [];
      let i = cursor[sym] ?? 0;
      while (i < pp.length && pp[i].t <= t) px[sym] = pp[i++].p;
      cursor[sym] = i;
    }
    while (fi < fs.length && fs[fi].at <= t) {
      const f = fs[fi++];
      const d = f.buy ? f.qty : -f.qty;
      qty[f.symbol] = (qty[f.symbol] ?? 0) + d;
      cash[f.symbol] = (cash[f.symbol] ?? 0) - d * f.price;
      if (!(px[f.symbol] > 0)) px[f.symbol] = f.price;
    }
    if (t === end) for (const sym of syms) if (endPrices[sym] > 0) px[sym] = endPrices[sym];
    let pl = 0;
    for (const sym of syms) {
      const s0 = start[sym] ?? 0;
      const p = px[sym] ?? 0;
      pl += s0 * (p - (prevClose[sym] ?? p)) + (qty[sym] ?? 0) * p + (cash[sym] ?? 0);
    }
    out.push({ t, pl: Math.round(pl * 100) / 100 });
  }
  return out;
}

/**
 * Her entry's real size, from her fills: every fill of an entry order, and of any order whose first fill comes
 * within ENTRY_MERGE_MS of her first entry fill (fast clicks), plus what entry orders still filling have left.
 * Her lot is never taken from a position read alone, which can land mid-fill (125 of a 1,000-share order made
 * her lot 125 and my size 8×). Counting is by fill id, so the same fills can be passed again safely.
 */
export function countEntry(
  e: LegEntry,
  fills: HerFill[],
  symbol: string,
  long: boolean,
  open: HerOpenOrder[] = [],
  nowQty?: number,
): LegEntry {
  const lot = { ...(e.lot ?? {}) };
  // Only the part of a fill that opens or adds on this side counts: a sale that first closes her long (a flip,
  // or closing one trade and opening the next a second later) is not part of her short entry.
  const opening = new Map<string, number>();
  if (nowQty !== undefined) {
    const all = fills.filter((f) => f.symbol === symbol).sort((a, b) => (a.at ?? 0) - (b.at ?? 0));
    const signed = (f: HerFill) => (f.side.toLowerCase() === "buy" ? f.qty : -f.qty);
    let pos = nowQty - all.reduce((n, f) => n + signed(f), 0);
    const onSide = (p: number) => Math.max(0, long ? p : -p);
    for (const f of all) {
      const before = onSide(pos);
      pos += signed(f);
      opening.set(f.id, Math.max(0, onSide(pos) - before));
    }
  }
  const orders = new Set([...(e.orders ?? []), ...(e.order ? [e.order] : [])]);
  let at = e.at;
  const rel = fills
    .filter((f) => f.symbol === symbol && (f.side.toLowerCase() === "buy") === long)
    .sort((a, b) => (a.at ?? 0) - (b.at ?? 0));
  for (const f of rel) {
    const id = f.orderId ?? f.id;
    const t = f.at ?? 0;
    if (at === undefined && orders.has(id) && t) at = t;
    const inWindow = at !== undefined && t > 0 && t >= at - 2_000 && t - at <= ENTRY_MERGE_MS;
    if (!orders.has(id) && !inWindow) continue;
    const q = nowQty !== undefined ? (opening.get(f.id) ?? 0) : f.qty;
    if (q <= 0) continue;
    orders.add(id);
    lot[f.id] = q;
  }
  const filled = Object.values(lot).reduce((n, q) => n + q, 0);
  const left = open
    .filter((o) => orders.has(o.id) && o.symbol === symbol && (o.side.toLowerCase() === "buy") === long)
    .reduce((n, o) => n + Math.max(o.qty - o.filled, 0), 0);
  let count = filled + left;
  // Her entry can't be bigger than what she holds on that side now (her position already includes what her
  // orders still have to fill): fills and positions report at different moments, so a fill closing her other
  // side can look like part of this entry.
  if (nowQty !== undefined) count = Math.min(count, Math.max(e.herLot, Math.max(0, long ? nowQty : -nowQty)));
  return { ...e, at, orders: [...orders], lot, herLot: Math.max(e.herLot, count) };
}

/**
 * When her current run on one side of a ticker began (her last move from flat), from today's fills and what she
 * holds now: the time of that first fill, or null when she has held it since before today's first fill.
 */
export function entryStart(fills: HerFill[], symbol: string, long: boolean, nowQty: number): number | null {
  const rel = fills.filter((f) => f.symbol === symbol).sort((a, b) => (a.at ?? 0) - (b.at ?? 0));
  const signed = (f: HerFill) => (f.side.toLowerCase() === "buy" ? f.qty : -f.qty);
  let pos = nowQty - rel.reduce((n, f) => n + signed(f), 0);
  let start: number | null = null;
  for (const f of rel) {
    const side = (p: number) => (long ? p > 0 : p < 0);
    const before = pos;
    pos += signed(f);
    if (!side(before) && side(pos)) start = f.at ?? null;
    if (!side(pos)) start = null;
  }
  return start;
}

/**
 * Her position can only shrink through her own fills. A reading that shows her smaller (or flipped) with no sale
 * of hers behind it (no recent fill on the reducing side, no reducing order filling) is a read that landed
 * between her fills and her position updating: keep the last accepted value instead of trading on it. If the
 * smaller value is still there after `graceMs`, accept it anyway (her fills may simply be late).
 */
export function guardReductions(
  prev: Positions | null,
  now: Positions,
  symbols: string[],
  hasReducer: (symbol: string, side: "buy" | "sell") => boolean,
  since: Record<string, number>,
  nowMs: number,
  graceMs = 60_000,
): { accepted: Positions; held: string[]; since: Record<string, number> } {
  const accepted: Positions = { ...now };
  const held: string[] = [];
  const out: Record<string, number> = {};
  if (!prev) return { accepted, held, since: out };
  for (const sym of symbols) {
    if (!(sym in prev)) continue;
    const p = prev[sym] ?? 0;
    const n = now[sym] ?? 0;
    const shrinks = p !== 0 && (Math.sign(n) !== Math.sign(p) || Math.abs(n) < Math.abs(p));
    if (!shrinks || hasReducer(sym, p > 0 ? "sell" : "buy")) continue;
    const first = since[sym] ?? nowMs;
    if (nowMs - first >= graceMs) continue;
    out[sym] = first;
    accepted[sym] = p;
    held.push(`${sym} ${p} → ${n}`);
  }
  return { accepted, held, since: out };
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
export function sizeBuy(
  c: SizingConfig,
  ask: number,
  herShares: number,
  herPrice: number | null,
  held: number,
  per: { adds?: number; multShares?: number | null } = {},
): { shares: number; why: string } {
  if (!(ask > 0)) return { shares: 0, why: "no ask price" };
  const adds = per.adds ?? 1;
  let shares: number;
  if (c.mode === "shares") shares = Math.floor(c.shares) * adds;
  else if (c.mode === "multiplier") shares = per.multShares ?? Math.floor(herShares * c.multiplier + 1e-9);
  else if (c.mode === "match") {
    if (!herPrice || !(herPrice > 0)) return { shares: 0, why: "no fill price of the A-book's to match" };
    shares = Math.floor((herShares * herPrice * c.ratio) / ask);
  } else shares = Math.floor(c.fixedDollars / ask) * adds;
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
export function limitPrice(side: Instruction, bid: number, ask: number, pct = DEFAULT_EXT_LIMIT_PCT): number {
  const f = pct / 100;
  return Math.round((isBuyish(side) ? ask * (1 + f) : bid * (1 - f)) * 100) / 100;
}

/** The Schwab order body for one mirror trade. */
export function mirrorOrder(side: Instruction, symbol: string, shares: number, session: Exclude<Session, "closed">, bid: number, ask: number, pct = DEFAULT_EXT_LIMIT_PCT) {
  const leg = [{ instruction: side, quantity: shares, instrument: { symbol, assetType: "EQUITY" } }];
  return session === "regular"
    ? { orderType: "MARKET", session: "NORMAL", duration: "DAY", orderStrategyType: "SINGLE", orderLegCollection: leg }
    : { orderType: "LIMIT", session: "SEAMLESS", duration: "DAY", orderStrategyType: "SINGLE", price: limitPrice(side, bid, ask, pct).toFixed(2), orderLegCollection: leg };
}

/** Her Alpaca positions → signed share counts for the authorized symbols (qty is a string, negative for shorts). */
/** One of her open orders on Alpaca: signed size (+ buy, − sell) and how much of it has filled. */
export interface HerOpenOrder {
  id: string;
  symbol: string;
  side: string;
  qty: number;
  filled: number;
  /** Alpaca order type (market, limit, stop, stop_limit, trailing_stop) and, for stops, the trigger price now. */
  type?: string;
  stop?: number | null;
  /** Limit price (limit orders, e.g. the profit-target leg of her bracket). */
  limit?: number | null;
}

const STOP_TYPES = new Set(["stop", "stop_limit", "trailing_stop"]);

/**
 * The exit orders of mine that should be waiting at Schwab for one position (invert): a limit at her stop-loss's
 * price (her stop is my take-profit) and / or a stop at her profit target's price (her target is my stop). With
 * both, they go to Schwab as one OCO order, so only one can fill.
 */
export interface TpWant {
  symbol: string;
  leg: LegKey;
  side: "BUY_TO_COVER" | "SELL";
  /** My limit price (= her stop), or null for none. */
  price: number | null;
  /** My stop price (= her profit target), or null for none. */
  stopPx: number | null;
  shares: number;
  /** Her stop order my limit follows ("" for none). */
  stopId: string;
  /** Her profit-target order my stop follows. */
  targetId?: string | null;
}

/** Which of her resting exit orders to copy: her stops (as my limits) and / or her profit targets (as my stops). */
export interface TpKinds {
  limit: boolean;
  stop: boolean;
}

/**
 * Resting exit orders to keep at Schwab (invert only), for each position of hers the mirror holds a leg of:
 * - `limit`: her protective stop (a sell stop under her long, a buy stop over her short; usually the stop half of
 *   her bracket / OCO) becomes a limit order closing my opposite position at the same price: my take-profit.
 * - `stop`: her profit-target limit (a sell limit over her long, a buy limit under her short) becomes a stop order
 *   of mine at the same price. It triggers on a touch, even if her limit doesn't fill.
 * With several of a kind, the nearest one (it triggers first), sized by its share of her position; the next one
 * follows once it has filled. With both kinds, the smaller size (they're one OCO order). `hold` = legs a resting
 * order already closed while she stayed in: none for those.
 */
export function wantTakeProfits(her: Positions, orders: HerOpenOrder[], legs: Legs, dir: Direction, u: Universe, hold: Record<string, unknown> = {}, kinds: TpKinds = { limit: true, stop: false }): Record<string, TpWant> {
  const out: Record<string, TpWant> = {};
  if (dir !== "invert" || (!kinds.limit && !kinds.stop)) return out;
  for (const sym of u.symbols) {
    const pos = her[sym] ?? 0;
    if (!pos) continue;
    const leg: LegKey = `${sym}${pos > 0 ? "+" : "-"}`;
    const held = legs[leg] ?? 0;
    if (!(held > 0) || leg in hold) continue;
    const exitSide = pos > 0 ? "sell" : "buy";
    const exits = orders.filter((o) => o.symbol.toUpperCase() === sym && o.side.toLowerCase() === exitSide && o.qty - o.filled > 0);
    const sizeOf = (o: HerOpenOrder) => {
      const left = o.qty - o.filled;
      return left >= Math.abs(pos) ? held : Math.floor((held * left) / Math.abs(pos));
    };
    // Her stop: under her long / over her short, the highest / lowest triggers first.
    const stops = kinds.limit ? exits.filter((o) => STOP_TYPES.has(String(o.type ?? "").toLowerCase()) && (o.stop ?? 0) > 0) : [];
    const near = stops.length ? stops.reduce((a, b) => ((pos > 0 ? (b.stop ?? 0) > (a.stop ?? 0) : (b.stop ?? 0) < (a.stop ?? 0)) ? b : a)) : null;
    // Her profit target: over her long / under her short, the lowest / highest fills first.
    const targets = kinds.stop ? exits.filter((o) => String(o.type ?? "").toLowerCase() === "limit" && (o.limit ?? 0) > 0) : [];
    const tgt = targets.length ? targets.reduce((a, b) => ((pos > 0 ? (b.limit ?? 0) < (a.limit ?? 0) : (b.limit ?? 0) > (a.limit ?? 0)) ? b : a)) : null;
    const sizes = [near, tgt].filter((o): o is HerOpenOrder => !!o).map(sizeOf);
    if (!sizes.length) continue;
    const shares = Math.min(...sizes);
    if (!(shares > 0)) continue;
    const t = legTarget(leg, dir, u);
    out[sym] = {
      symbol: t.symbol,
      leg,
      side: t.short ? "BUY_TO_COVER" : "SELL",
      price: near ? Math.round((near.stop ?? 0) * 100) / 100 : null,
      stopPx: tgt ? Math.round((tgt.limit ?? 0) * 100) / 100 : null,
      shares,
      stopId: near?.id ?? "",
      targetId: tgt?.id ?? null,
    };
  }
  return out;
}

/** Same order at Schwab as wanted: nothing to place, move or resize. */
export function tpSame(h: Pick<TpWant, "side" | "price" | "shares"> & { stopPx?: number | null; filled: number }, x: Pick<TpWant, "side" | "price" | "shares"> & { stopPx?: number | null }): boolean {
  const px = (a: number | null | undefined, b: number | null | undefined) => (a ?? null) === null ? (b ?? null) === null : (b ?? null) !== null && Math.abs((a as number) - (b as number)) < 0.005;
  return h.side === x.side && px(h.price, x.price) && px(h.stopPx, x.stopPx) && h.shares - h.filled === x.shares;
}

/**
 * An OCO at Schwab whose wanted form just lost one side, the other side unchanged: what happens as her bracket
 * ends (her stop fires and Alpaca cancels her profit target, or the other way round). Her exit fill follows in
 * a moment, so the OCO is kept for a few seconds instead of being swapped for a single order.
 */
export function tpSideDropped(h: Pick<TpWant, "side" | "price" | "shares"> & { stopPx?: number | null; filled: number }, x: Pick<TpWant, "side" | "price" | "shares"> & { stopPx?: number | null }): boolean {
  if (h.price == null || h.stopPx == null || h.side !== x.side || h.shares - h.filled !== x.shares) return false;
  const near = (a: number, b: number | null | undefined) => b != null && Math.abs(a - b) < 0.005;
  return (x.stopPx == null && near(h.price, x.price)) || (x.price == null && near(h.stopPx, x.stopPx));
}

/**
 * The Schwab order for one position's resting exit: a day limit (take-profit), a day stop, or both as one OCO
 * (one fills, Schwab cancels the other). Regular session only.
 */
export function takeProfitOrder(w: Pick<TpWant, "symbol" | "side" | "price" | "shares"> & { stopPx?: number | null }) {
  const leg = () => [{ instruction: w.side, quantity: w.shares, instrument: { symbol: w.symbol, assetType: "EQUITY" } }];
  const limit = w.price !== null && w.price > 0 ? { orderType: "LIMIT", session: "NORMAL", duration: "DAY", orderStrategyType: "SINGLE", price: w.price.toFixed(2), orderLegCollection: leg() } : null;
  const stop = w.stopPx != null && w.stopPx > 0 ? { orderType: "STOP", session: "NORMAL", duration: "DAY", orderStrategyType: "SINGLE", stopPrice: w.stopPx.toFixed(2), orderLegCollection: leg() } : null;
  if (limit && stop) return { orderStrategyType: "OCO", childOrderStrategies: [limit, stop] };
  return limit ?? stop;
}

/** Her exit fill at (about) her stop's price: then my take-profit gets its second to fill before I go to market. */
export const nearStop = (fillPx: number | null | undefined, stop: number) => !!fillPx && stop > 0 && Math.abs(fillPx - stop) / stop <= 0.003;

/**
 * Her positions counting each order that has started filling as if it had filled completely: a 1,040-share order
 * that fills in five pieces moves her position once, by 1,040, on its first piece. An order that hasn't filled
 * anything yet (a resting limit) doesn't count. If she cancels the rest, the next check sees the smaller position.
 */
export function projectPositions(positions: Positions, orders: HerOpenOrder[], symbols: string[]): { positions: Positions; filling: string[] } {
  const out: Positions = { ...positions };
  const filling: string[] = [];
  for (const o of orders) {
    const sym = o.symbol.toUpperCase();
    const left = o.qty - o.filled;
    if (!symbols.includes(sym) || !(o.filled > 0) || !(left > 0)) continue;
    const sign = o.side.toLowerCase() === "buy" ? 1 : -1;
    out[sym] = (out[sym] ?? 0) + sign * left;
    filling.push(`${o.side.toUpperCase()} ${sym} ${o.filled} of ${o.qty}`);
  }
  return { positions: out, filling };
}

export function parseAlpacaPositions(rows: { symbol?: string; qty?: string | number; side?: string }[], symbols: string[]): Positions {
  const out: Positions = {};
  for (const r of rows) {
    const s = String(r.symbol ?? "").toUpperCase();
    if (!symbols.includes(s)) continue;
    let q = Number(r.qty);
    if (!Number.isFinite(q)) continue;
    if (r.side === "short" && q > 0) q = -q;
    out[s] = q;
  }
  // Missing = 0: every authorized symbol is always reported.
  for (const s of symbols) out[s] ??= 0;
  return out;
}

// ---- P/L of the mirror's own trades ----

export interface MirrorTrade {
  at: number;
  /** Live orders: set once Schwab reports the order done (filled, or what didn't fill was handled). */
  checked?: boolean;
  /** Shares sent, when fewer filled (shares is then what filled). */
  sent?: number;
  /** Economic side (a short sale is a SELL, a cover a BUY), which is what the P/L needs. */
  side: "BUY" | "SELL";
  /** The Schwab instruction sent (older trades: missing = side). */
  instruction?: Instruction;
  symbol: string;
  shares: number;
  /** Fill price estimate: the ask (buy) / bid (sell) when sent, or the limit price in extended hours. */
  price: number;
  dry: boolean;
  leg: LegKey;
  why: string;
  orderId?: string | null;
  /** Her side of it: the fill that triggered this trade (when known) and her ETF's price when mine was sent. */
  herSymbol?: string;
  herShares?: number;
  herPrice?: number | null;
  herFillAt?: number | null;
  herNow?: number | null;
  /** Her Alpaca account it was copied from, e.g. "Live …1234" (older trades: missing = her paper account). */
  herAccount?: string;
  /** Clock times (ms) at each step from her fill to my order, to see where the time goes. */
  hops?: Hops;
}

/** Times (ms since epoch) along the way from her fill to my fill. Railway and Vercel clocks can differ by a few ms. */
export interface Hops {
  /** What started the check: the listener (stream), its 5-second check, or the minute cron. */
  source?: "stream" | "check" | "cron";
  /** The listener got Alpaca's fill message (Railway clock). */
  heard?: number | null;
  /** The listener sent its call to Vercel (Railway clock); later than heard when it waited or retried. */
  sent?: number | null;
  /** Which call of the listener this was (0 = first; later ones retried because her position hadn't caught up). */
  tries?: number | null;
  /** Her fills the listener heard on the stream for this call (proof of a sale before Alpaca's fill list shows it). */
  streamFills?: unknown;
  /** Vercel got the call. */
  arrived?: number;
  /** The check started (after waiting for any check already running). */
  locked?: number;
  /** Her positions and fills read from Alpaca. */
  herRead?: number;
  /** My Schwab account, quotes and position read, just before the order. */
  schwabRead?: number;
  /** Schwab accepted the order. */
  accepted?: number;
  /** Schwab filled it (live trades, from Schwab's order record). */
  filled?: number | null;
}

/** A fill of hers as the listener heard it on Alpaca's trade_updates stream, passed along with its call. */
export interface StreamFill {
  symbol: string;
  side: "buy" | "sell";
  qty: number;
  price: number;
  /** Fill time (Alpaca's timestamp, ms). */
  at: number;
}

/**
 * The listener's fills from a call's JSON body: only well-formed ones in the authorized symbols, at most 20,
 * and from the last 10 minutes (by this clock). Anything else is ignored, never trusted.
 */
export function parseStreamFills(body: unknown, symbols: string[], now: number): StreamFill[] {
  const list = (body as { fills?: unknown } | null)?.fills;
  if (!Array.isArray(list)) return [];
  const out: StreamFill[] = [];
  for (const x of list.slice(0, 20)) {
    const f = x as Record<string, unknown>;
    const symbol = String(f?.symbol ?? "").toUpperCase();
    const side = String(f?.side ?? "").toLowerCase();
    const qty = Number(f?.qty);
    const price = Number(f?.price);
    const at = Number(f?.at);
    if (!symbols.includes(symbol) || (side !== "buy" && side !== "sell") || !(qty > 0) || !(price > 0) || !Number.isFinite(at) || Math.abs(now - at) > 10 * 60_000) continue;
    out.push({ symbol, side, qty, price, at });
  }
  return out;
}

export const HOP_STEPS = [
  { key: "toListener", short: "to listener", label: "Alpaca → listener", tip: "her fill time to the listener getting Alpaca's message" },
  { key: "listenerWait", short: "listener wait", label: "Listener wait", tip: "the listener waiting (a check already running, or retrying because her position hadn't updated yet)" },
  { key: "toVercel", short: "to Vercel", label: "Listener → Vercel", tip: "network call from Railway to Vercel, incl. a cold start" },
  { key: "cron", short: "wait for check", label: "Wait for check", tip: "no listener trigger: her fill to the minute check (or 5-second check) picking it up" },
  { key: "lock", short: "lock", label: "Wait for lock", tip: "another check was still running" },
  { key: "herRead", short: "read A-book", label: "Read A-book", tip: "reading her positions, orders and fills from Alpaca" },
  { key: "schwabRead", short: "Schwab checks", label: "Schwab checks", tip: "my account, quote and position at Schwab, just before the order" },
  { key: "order", short: "order", label: "Order → Schwab", tip: "sending the order until Schwab accepts it" },
  { key: "fill", short: "fill", label: "Schwab fill", tip: "Schwab accepting the order to it filling" },
] as const;
export type HopKey = (typeof HOP_STEPS)[number]["key"];

/** Milliseconds per step for one trade (steps it can't measure are left out). */
export function hopSegments(t: Pick<MirrorTrade, "herFillAt" | "hops">): Partial<Record<HopKey, number>> {
  const h = t.hops;
  if (!h) return {};
  const out: Partial<Record<HopKey, number>> = {};
  const d = (a: number | null | undefined, b: number | null | undefined) => (a && b ? Math.round(b - a) : undefined);
  const set = (k: HopKey, v: number | undefined) => {
    if (v !== undefined) out[k] = v;
  };
  if (h.source === "stream" && h.heard) {
    set("toListener", d(t.herFillAt, h.heard));
    set("listenerWait", d(h.heard, h.sent));
    set("toVercel", d(h.sent, h.arrived));
  } else set("cron", d(t.herFillAt, h.arrived));
  set("lock", d(h.arrived, h.locked));
  set("herRead", d(h.locked, h.herRead));
  set("schwabRead", d(h.herRead, h.schwabRead));
  set("order", d(h.schwabRead, h.accepted));
  set("fill", d(h.accepted, h.filled));
  return out;
}

/** Older trades were all copied from her paper account, read with the env-var keys. */
export const OLD_HER_ACCOUNT = "Paper";

/** One day of my fills against hers, per account copied from and live / dry run. */
export interface FillDay {
  date: string;
  account: string;
  dry: boolean;
  trades: number;
  shares: number;
  /** Trades with her fill price known (the rest are corrections, or her fill wasn't found). */
  matched: number;
  matchedShares: number;
  /** My price vs hers × shares, + = it cost me. */
  slippage: number;
  /** slippage ÷ matched shares, in cents. */
  centsPerShare: number | null;
  worst: number | null;
  avgDelaySec: number | null;
  /** Half my trades were placed faster than this after her fill. */
  medianDelaySec?: number | null;
  maxDelaySec: number | null;
  /** Catch-up trades (the minute check fixing a position): not an answer to a fill of hers, so not timed. */
  catchUps?: number;
  /** Median ms per step (trades with timing recorded), and how many trades that covers. */
  hops?: Partial<Record<HopKey, number>>;
  hopTrades?: number;
  /** 2 = catch-ups not timed (older saved rows timed them against an old fill of hers). */
  v?: number;
  /** Some trades' cost estimated (opposite ETF). */
  estimated: boolean;
}

/**
 * The fill history rows: a day saved by the P/L view (each of my real Schwab fills against the A-book fill it
 * answered) always wins. A day only the trade log has is a rough guess, marked estimated: the log keeps the
 * quote when my order was sent, not my fill. Rows saved before v2 timed catch-ups against an old fill: the log
 * wins over those while it still has the day.
 */
export function mergeFillDays(computed: FillDay[], saved: FillDay[]): FillDay[] {
  const rows = new Map(computed.map((d) => [fillDayKey(d), { ...d, estimated: d.estimated || d.matched > 0 }]));
  for (const d of saved) {
    if (!d?.date) continue;
    const k = fillDayKey(d);
    if (d.v === 2 || !rows.has(k)) rows.set(k, d);
  }
  // A row with no trade matched to the A-book beside a real row that day (same mode) is a mirror fill that
  // wasn't matched to its order when it was saved (e.g. Dec 14's 91-share take-profit), not a separate account.
  const real = new Set([...rows.values()].filter((d) => d.matched > 0).map((d) => `${d.date}|${d.dry}`));
  for (const [k, d] of rows) if (d.matched === 0 && real.has(`${d.date}|${d.dry}`)) rows.delete(k);
  return [...rows.values()].sort((a, b) => (a.date === b.date ? a.account.localeCompare(b.account) : b.date.localeCompare(a.date)));
}

/**
 * The Schwab order a mirror trade's fill came under, when its own id isn't there: an OCO's fill is booked under
 * the order of its side that filled, not the pair's id the mirror holds. Same ticker and direction, the same
 * shares, within 15 s of the trade; null when none (or more than one) fits.
 */
export function looseFillFor(t: { at: number; side: "BUY" | "SELL"; symbol: string; shares: number }, groups: { id: string; time: number; symbol: string; qty: number }[]): string | null {
  const fits = groups.filter((g) => g.symbol === t.symbol && Math.sign(g.qty) === (t.side === "BUY" ? 1 : -1) && Math.abs(g.qty) === t.shares && Math.abs(g.time - t.at) <= 15_000);
  return fits.length === 1 ? fits[0].id : null;
}

/** Which of her accounts a trade was copied from. */
export const tradeAccount = (t: Pick<MirrorTrade, "herAccount">) => t.herAccount ?? OLD_HER_ACCOUNT;

/**
 * Which of her accounts my P/L on `date` belongs to: the accounts of that day's mirror trades, plus the account
 * whose shares were still held coming into the day (the last earlier trade in a ticker still open). `trades`
 * is one kind (live or dry run); `dateOf` gives a trade's ET date.
 */
export function dayAccounts(trades: MirrorTrade[], date: string, dateOf: (at: number) => string): string[] {
  const out = new Set<string>();
  for (const sym of [...new Set(trades.map((t) => t.symbol))]) {
    const before = trades.filter((t) => t.symbol === sym && dateOf(t.at) < date).sort((a, b) => a.at - b.at);
    const held = before.reduce((n, t) => n + (t.side === "BUY" ? t.shares : -t.shares), 0);
    if (held !== 0) out.add(tradeAccount(before[before.length - 1]));
  }
  for (const t of trades) if (dateOf(t.at) === date) out.add(tradeAccount(t));
  return [...out];
}

/**
 * My P/L for one day counted for `account` only: all of `whole` when the day was all that account's, nothing when
 * none of it was, and `split()` (that account's trades on their own) when the day mixed accounts.
 */
export function accountDayPl(owners: string[], account: string, whole: number, split: () => number): number {
  if (!owners.includes(account)) return 0;
  return owners.length === 1 ? whole : split();
}

export const fillDayKey = (d: Pick<FillDay, "date" | "account" | "dry">) => `${d.date}|${d.account}|${d.dry ? "dry" : "live"}`;

/** A trade placed by the minute check to fix a position, not in answer to one fill of hers. */
export const isCatchUp = (t: Pick<MirrorTrade, "why">) => /^check:/.test(t.why ?? "");

function median(xs: number[]): number | null {
  if (!xs.length) return null;
  const a = [...xs].sort((x, y) => x - y);
  const m = a.length >> 1;
  return Math.round((a.length % 2 ? a[m] : (a[m - 1] + a[m]) / 2) * 10) / 10;
}

/** Group trades (each with its FillDiff) into FillDay rows. `dateOf` gives a trade's ET date. */
export function fillDays(trades: (MirrorTrade & { diff: FillDiff })[], dateOf: (at: number) => string): FillDay[] {
  const m = new Map<string, FillDay & { delays: number[]; steps: Partial<Record<HopKey, number[]>> }>();
  for (const t of trades) {
    if (!(t.shares > 0)) continue;
    const base = { date: dateOf(t.at), account: t.herAccount ?? OLD_HER_ACCOUNT, dry: t.dry };
    const k = fillDayKey(base);
    let d = m.get(k);
    if (!d) {
      d = { ...base, trades: 0, shares: 0, matched: 0, matchedShares: 0, slippage: 0, centsPerShare: null, worst: null, avgDelaySec: null, medianDelaySec: null, maxDelaySec: null, catchUps: 0, estimated: false, v: 2, delays: [], steps: {}, hopTrades: 0 };
      m.set(k, d);
    }
    d.trades++;
    d.shares += t.shares;
    if (t.diff.lagCost !== null) {
      d.matched++;
      d.matchedShares += t.shares;
      d.slippage += t.diff.lagCost;
      d.worst = d.worst === null ? t.diff.lagCost : Math.max(d.worst, t.diff.lagCost);
      if (t.diff.estimated) d.estimated = true;
      if (t.diff.delaySec !== null && !isCatchUp(t)) d.delays.push(t.diff.delaySec);
    }
    if (isCatchUp(t)) d.catchUps = (d.catchUps ?? 0) + 1;
    else if (t.hops) {
      d.hopTrades = (d.hopTrades ?? 0) + 1;
      for (const [k, v] of Object.entries(hopSegments(t))) (d.steps[k as HopKey] ??= []).push(v);
    }
  }
  return [...m.values()]
    .map(({ delays, steps, ...d }) => ({
      ...d,
      hops: Object.fromEntries(Object.entries(steps).map(([k, v]) => [k, Math.round((median(v) ?? 0))])) as Partial<Record<HopKey, number>>,
      slippage: Math.round(d.slippage * 100) / 100,
      centsPerShare: d.matchedShares ? Math.round((d.slippage / d.matchedShares) * 10000) / 100 : null,
      avgDelaySec: delays.length ? Math.round((delays.reduce((a, b) => a + b, 0) / delays.length) * 10) / 10 : null,
      medianDelaySec: median(delays),
      maxDelaySec: delays.length ? Math.max(...delays) : null,
    }))
    .sort((a, b) => (a.date === b.date ? a.account.localeCompare(b.account) : b.date.localeCompare(a.date)));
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
  last: Record<string, number>,
  prevClose: Record<string, number | null>,
): number {
  let pl = 0;
  const syms = [...new Set([...Object.keys(now), ...fillsToday.map((f) => f.symbol)])];
  for (const sym of syms) {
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
export function pnlSince(trades: MirrorTrade[], since: number, last: Record<string, number>, prevClose: Record<string, number | null>): number {
  let pl = 0;
  for (const sym of [...new Set(trades.map((t) => t.symbol))]) {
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

// ---- Daily cutoff ----

/** "15:45" -> minutes after midnight, or null when not a valid 24-hour time. */
export function parseHHMM(v: string): number | null {
  const m = /^(\d{1,2}):(\d{2})$/.exec(v.trim());
  if (!m) return null;
  const h = Number(m[1]);
  const min = Number(m[2]);
  return h < 24 && min < 60 ? h * 60 + min : null;
}

/** Past today's cutoff (ET)? cutoff is "HH:MM" or null (no cutoff). */
export function pastCutoff(now: number, cutoff: string | null): boolean {
  const c = cutoff ? parseHHMM(cutoff) : null;
  return c !== null && etParts(now).minutesOfDay >= c;
}

/** Entry window (ET, 24h "HH:MM"): new positions and adds only from `from` up to `to`. */
export interface EntryWindow {
  from: string;
  to: string;
}

/** True when an entry window is set and `now` is outside it (closes still follow her; only opens wait). */
export function outsideEntryWindow(now: number, w: EntryWindow | null | undefined): boolean {
  if (!w) return false;
  const f = parseHHMM(w.from);
  const t = parseHHMM(w.to);
  if (f === null || t === null) return false;
  const m = etParts(now).minutesOfDay;
  return m < f || m >= t;
}

// ---- Her orders: one "add" per order, not per partial fill ----

export interface HerFill {
  id: string;
  orderId: string | null;
  symbol: string;
  side: string;
  qty: number;
  /** Fill time (ms); 0 when unknown. */
  at?: number;
}

export interface HerFillRow {
  at: number;
  side: string;
  qty: number;
  symbol: string;
  price: number;
  orderId?: string | null;
}

/**
 * The order of hers that one of my trades mirrored: her latest order in that ticker, on the matching side
 * (invert: her buy for my short sale or sale, her sale for my buy; copy: the same side), whose fills started
 * by my trade (2 s of clock slack). Its price is the average of all that order's fills; its time is her latest fill of it by my trade (the one I was answering).
 * The mirror can act on her position before Alpaca reports the fill, so this is matched afterwards from her
 * actual fills rather than taken from whatever fill price the mirror had seen when it traded.
 */
export function herOrderFor(
  t: { at: number; symbol: string; side: "BUY" | "SELL" },
  fills: HerFillRow[],
  dir: Direction,
): { price: number; at: number; qty: number } | null {
  const herBuy = dir === "invert" ? t.side === "SELL" : t.side === "BUY";
  const side = fills.filter((f) => f.symbol === t.symbol && (f.side.toLowerCase() === "buy") === herBuy && f.qty > 0 && f.price > 0);
  const before = side.filter((f) => f.at <= t.at + 2000);
  if (!before.length) return null;
  const last = before.reduce((a, b) => (b.at > a.at ? b : a));
  const group = last.orderId ? side.filter((f) => f.orderId === last.orderId) : [last];
  const qty = group.reduce((n, f) => n + f.qty, 0);
  return {
    price: Math.round((group.reduce((n, f) => n + f.qty * f.price, 0) / qty) * 10000) / 10000,
    // The fill my trade was answering: her latest fill of that order by then, not the order's first.
    at: Math.max(...group.filter((f) => f.at <= t.at + 2000).map((f) => f.at)),
    qty,
  };
}

/** My take-profit limit (or the rest of it sent at market): it answers her stop, not her last fill. */
export const isTakeProfit = (t: { why: string }) => /^take-profit/.test(t.why);

/** My resting stop at her profit target: it answers her target filling, not her last fill. */
export const isTargetStop = (t: { why: string }) => /^stop at A-book profit target/.test(t.why);

/**
 * My trade paired with her fill (see herOrderFor), for the fills table. A catch-up isn't timed. A take-profit pairs
 * only with an exit of hers within 10 s of it (her stop filling); otherwise her stop didn't fill: it keeps her
 * stop price, isn't timed, and says so. A stop at her profit target can fill before her target does (mine
 * triggers when the price touches it, hers fills when the price trades through): it pairs with her next fill in
 * that ticker when that is her exit, and isn't timed; until then it keeps her target price.
 */
export function pairWithHer<T extends MirrorTrade>(t: T, fills: HerFillRow[], dir: Direction): T {
  if (isTargetStop(t)) {
    const herBuy = dir === "invert" ? t.side === "SELL" : t.side === "BUY";
    const next = fills.filter((f) => f.symbol === t.symbol && f.qty > 0 && f.price > 0 && f.at >= t.at - 10_000).sort((a, b) => a.at - b.at)[0];
    if (!next || (next.side.toLowerCase() === "buy") !== herBuy) {
      return /hasn't filled/.test(t.why) ? { ...t, herFillAt: null } : { ...t, herFillAt: null, why: `${t.why}; A-book target hasn't filled` };
    }
    const group = next.orderId ? fills.filter((f) => f.orderId === next.orderId && f.qty > 0 && f.price > 0) : [next];
    const qty = group.reduce((n, f) => n + f.qty, 0);
    return { ...t, herSymbol: t.symbol, herPrice: Math.round((group.reduce((n, f) => n + f.qty * f.price, 0) / qty) * 10000) / 10000, herFillAt: null };
  }
  const m = herOrderFor(t, fills, dir);
  if (isTakeProfit(t) && (!m || Math.abs(m.at - t.at) > 10_000)) {
    return /didn't fill/.test(t.why) ? { ...t, herFillAt: null } : { ...t, herFillAt: null, why: `${t.why}; A-book stop didn't fill` };
  }
  if (!m) return t;
  return { ...t, herSymbol: t.symbol, herPrice: m.price, herFillAt: isCatchUp(t) ? null : m.at };
}

export interface DayTrades {
  /** Round trips closed today (flat → position → flat, or a flip). */
  trades: number;
  /** Of those, how many made money. */
  wins: number;
  /** A position opened today and still open. */
  open: boolean;
}

/**
 * Her round trips in one ticker today, from her fills (signed: + bought) and what she held at the open.
 * A trade runs from flat back to flat; a flip closes one and opens the next. A position she already held at
 * the open isn't counted (its entry price isn't known here); counting starts once she's been flat.
 */
export function dayTrades(fills: { at: number; qty: number; price: number }[], startQty: number): DayTrades {
  const out: DayTrades = { trades: 0, wins: 0, open: false };
  let pos = startQty;
  let counting = startQty === 0;
  let avg = 0;
  let realized = 0;
  for (const f of [...fills].sort((a, b) => a.at - b.at)) {
    let q = f.qty;
    if (!q) continue;
    if (pos !== 0 && Math.sign(q) !== Math.sign(pos)) {
      const closing = Math.min(Math.abs(q), Math.abs(pos));
      if (counting) realized += closing * (f.price - avg) * Math.sign(pos);
      pos += Math.sign(q) * closing;
      q -= Math.sign(q) * closing;
      if (pos === 0) {
        if (counting) {
          out.trades += 1;
          if (realized > 1e-9) out.wins += 1;
        }
        counting = true;
        realized = 0;
      }
    }
    if (q !== 0) {
      avg = pos === 0 ? f.price : (avg * Math.abs(pos) + f.price * Math.abs(q)) / (Math.abs(pos) + Math.abs(q));
      pos += q;
    }
  }
  out.open = counting && pos !== 0;
  return out;
}

/** Her orders behind these fills on one side of a symbol, each with its first fill time. */
export function herOrdersIn(fills: HerFill[], symbol: string, long: boolean): HerOrderSeen[] {
  const m = new Map<string, number>();
  for (const f of fills) {
    if (f.symbol !== symbol || (f.side.toLowerCase() === "buy") !== long) continue;
    const id = f.orderId ?? f.id;
    const at = f.at || Date.now();
    m.set(id, Math.min(m.get(id) ?? Infinity, at));
  }
  return [...m].map(([id, at]) => ({ id, at }));
}
/** Per order of hers: shares filled so far, and shares the mirror has sized for it ("multiplier"). */
export interface OrderTrack {
  cum: number;
  mine: number;
}

/**
 * Size an opening intent from the new fills behind it. `adds` counts her orders not seen before (so later pieces
 * of an order add nothing); `multShares` is what her orders (at full size while still filling, see `open`) × multiplier now owe, minus what was
 * already sized for them (so pieces don't each round down to 0). known = false when no matching fill is found
 * (her position moved without one): the caller then treats it as one new add.
 */
export function addsFor(
  newFills: HerFill[],
  symbol: string,
  long: boolean,
  tracks: Record<string, OrderTrack>,
  multiplier: number,
  open: HerOpenOrder[] = [],
): { known: boolean; adds: number; multShares: number; orders: string[]; tracks: Record<string, OrderTrack> } {
  const rel = newFills.filter((f) => f.symbol === symbol && (long ? f.side.toLowerCase() === "buy" : f.side.toLowerCase() !== "buy"));
  const next = { ...tracks };
  if (!rel.length) return { known: false, adds: 1, multShares: 0, orders: [], tracks: next };
  const byOrder = new Map<string, number>();
  for (const f of rel) byOrder.set(f.orderId ?? f.id, (byOrder.get(f.orderId ?? f.id) ?? 0) + f.qty);
  let adds = 0;
  let multShares = 0;
  for (const [id, qty] of byOrder) {
    const t = next[id] ? { ...next[id] } : (adds++, { cum: 0, mine: 0 });
    t.cum += qty;
    // An order still filling counts at its full size: one order of mine for her whole order, on its first piece.
    const full = open.find((o) => o.id === id)?.qty ?? 0;
    const want = Math.floor(Math.max(t.cum, full) * multiplier + 1e-9);
    multShares += Math.max(want - t.mine, 0);
    t.mine = Math.max(want, t.mine);
    next[id] = t;
  }
  return { known: true, adds, multShares, orders: [...byOrder.keys()], tracks: next };
}

/** A mirror log line (newest first in the log). */
export interface FoldLine {
  at: number;
  level: "info" | "trade" | "warn" | "error";
  text: string;
}

/** The same warning or error again (numbers aside), within the last few lines: count it, don't add a line. */
const repeatKey = (l: FoldLine) => (l.level === "warn" || l.level === "error" ? l.text.replace(/\d+/g, "#").slice(0, 120) : null);
const REPEAT_RE = / · repeated (\d+)× since [^·]+$/;

/** Add a line to a newest-first log, folding a repeat of a recent warning or error into one line with a count. */
export function foldLine<L extends FoldLine>(log: L[], l: L): void {
  const k = repeatKey(l);
  const i = k === null ? -1 : log.slice(0, 12).findIndex((o) => repeatKey({ ...o, text: o.text.replace(REPEAT_RE, "") }) === k);
  if (i < 0) {
    log.unshift(l);
    return;
  }
  const o = log[i];
  const m = o.text.match(REPEAT_RE);
  const n = (m ? Number(m[1]) : 1) + 1;
  const since = m ? o.text.slice(o.text.lastIndexOf(" since ") + 7) : new Date(o.at).toLocaleTimeString("en-US", { timeZone: "America/New_York", hour: "numeric", minute: "2-digit" }) + " ET";
  log.splice(i, 1);
  log.unshift({ ...l, text: `${l.text.slice(0, 300)} · repeated ${n}× since ${since}` });
}

export type AlpacaOrderRow = { id?: string; symbol?: string; side?: string; qty?: string; filled_qty?: string; type?: string; order_type?: string; stop_price?: string | null; limit_price?: string | null; status?: string; legs?: AlpacaOrderRow[] | null };

/** Statuses after which an Alpaca order can't fill any more (today). */
const ALPACA_DONE = new Set(["filled", "canceled", "expired", "replaced", "rejected", "done_for_day", "stopped", "suspended"]);

/**
 * Still-working orders from Alpaca rows, with each bracket / OCO order's legs (its take-profit limit and its
 * stop-loss, which may show as "held") unrolled into orders of their own; each order once.
 */
export function workingOrders(rows: AlpacaOrderRow[], symbols: string[]): HerOpenOrder[] {
  const out = new Map<string, HerOpenOrder>();
  const walk = (r: AlpacaOrderRow) => {
    for (const l of r.legs ?? []) walk(l);
    const id = String(r.id ?? "");
    if (!id || out.has(id) || ALPACA_DONE.has(String(r.status ?? "").toLowerCase())) return;
    const stop = Number(r.stop_price);
    const limit = Number(r.limit_price);
    const o: HerOpenOrder = { id, symbol: String(r.symbol ?? "").toUpperCase(), side: String(r.side ?? ""), qty: Number(r.qty) || 0, filled: Number(r.filled_qty) || 0, type: String(r.type ?? r.order_type ?? ""), stop: Number.isFinite(stop) && stop > 0 ? stop : null, limit: Number.isFinite(limit) && limit > 0 ? limit : null };
    if (symbols.includes(o.symbol)) out.set(id, o);
  };
  for (const r of rows) walk(r);
  return [...out.values()];
}

// ---- Trades left out of the stats ----

/** Trades the stats leave out: my Schwab order ids; A-book fill id -> shares of it left out; and, per ticker, the
 * signed size of a left-out A-book position that is still open (its closing fills are left out as they arrive). */
export interface StatsSkip {
  mine: string[];
  her: Record<string, number>;
  herCarry: Record<string, number>;
}
export const noSkip = (): StatsSkip => ({ mine: [], her: {}, herCarry: {} });
const signedQty = (f: { side: string; qty: number }) => (f.side.toLowerCase() === "buy" ? f.qty : -f.qty);

/** A-book fills as the stats count them: left-out shares removed (a fill left out whole is dropped). */
export function keptHerFills<T extends { id: string; qty: number }>(fills: T[], skip: StatsSkip): T[] {
  return fills.map((f) => ({ ...f, qty: f.qty - Math.min(f.qty, skip.her[f.id] ?? 0) })).filter((f) => f.qty > 0);
}

/** Leave an A-book fill out of the stats, or put it back: its shares join (or leave) the open left-out position. */
export function toggleHerSkip(skip: StatsSkip, f: { id: string; symbol: string; side: string; qty: number }, on: boolean): StatsSkip {
  const her = { ...skip.her };
  const had = Math.min(f.qty, her[f.id] ?? 0);
  const want = on ? f.qty : 0;
  if (want) her[f.id] = want;
  else delete her[f.id];
  const sign = f.side.toLowerCase() === "buy" ? 1 : -1;
  const carry = (skip.herCarry[f.symbol] ?? 0) + sign * (want - had);
  return { ...skip, her, herCarry: { ...skip.herCarry, [f.symbol]: carry } };
}

/** New A-book fills that close a left-out position still open: left out too (up to its size). */
export function absorbHerFills(skip: StatsSkip, fills: { id: string; symbol: string; side: string; qty: number }[]): { skip: StatsSkip; absorbed: { id: string; symbol: string; qty: number }[] } {
  const her = { ...skip.her };
  const herCarry = { ...skip.herCarry };
  const absorbed: { id: string; symbol: string; qty: number }[] = [];
  for (const f of fills) {
    const c = herCarry[f.symbol] ?? 0;
    const q = signedQty(f);
    if (!c || !q || Math.sign(q) === Math.sign(c) || f.id in her) continue;
    const take = Math.min(Math.abs(q), Math.abs(c));
    her[f.id] = take;
    herCarry[f.symbol] = c + Math.sign(q) * take;
    absorbed.push({ id: f.id, symbol: f.symbol, qty: take });
  }
  return { skip: { ...skip, her, herCarry }, absorbed };
}

// ---- One point per trade ----

export interface RoundTrip {
  /** When it closed (ms). */
  t: number;
  openedAt: number;
  symbol: string;
  long: boolean;
  /** The most shares held in it. */
  shares: number;
  entry: number;
  exit: number;
  pl: number;
}

/**
 * Today's closed trades from fills (signed qty: + bought), one per trip from flat back to flat; a flip closes one
 * and opens the next. Shares already held before the first fill aren't a trade (their entry isn't known), and a
 * position still open isn't one yet.
 */
export function roundTrips(fills: { at: number; symbol: string; qty: number; price: number }[], start: Record<string, number> = {}): RoundTrip[] {
  const out: RoundTrip[] = [];
  const bySym = new Map<string, typeof fills>();
  for (const f of fills) if (f.qty && f.price > 0) bySym.set(f.symbol, [...(bySym.get(f.symbol) ?? []), f]);
  for (const [symbol, fs] of bySym) {
    let pos = start[symbol] ?? 0;
    let counting = pos === 0;
    let cost = 0; // shares × entry price of the open trade
    let bought = 0; // shares that opened it
    let proceeds = 0; // shares × exit price
    let peak = 0;
    let openedAt = 0;
    let realized = 0;
    for (const f of [...fs].sort((a, b) => a.at - b.at)) {
      let q = f.qty;
      if (pos !== 0 && Math.sign(q) !== Math.sign(pos)) {
        const closing = Math.min(Math.abs(q), Math.abs(pos));
        const avg = bought ? cost / bought : 0;
        realized += closing * (f.price - avg) * Math.sign(pos);
        proceeds += closing * f.price;
        const side = Math.sign(pos);
        pos += Math.sign(q) * closing;
        q -= Math.sign(q) * closing;
        if (pos === 0) {
          if (counting && bought) out.push({ t: f.at, openedAt, symbol, long: side > 0, shares: peak, entry: Math.round((cost / bought) * 10000) / 10000, exit: Math.round((proceeds / bought) * 10000) / 10000, pl: Math.round(realized * 100) / 100 });
          counting = true;
          cost = bought = proceeds = peak = realized = 0;
        }
      }
      if (q !== 0) {
        if (pos === 0) openedAt = f.at;
        pos += q;
        if (counting) {
          cost += Math.abs(q) * f.price;
          bought += Math.abs(q);
        }
        peak = Math.max(peak, Math.abs(pos));
      }
    }
  }
  return out.sort((a, b) => a.t - b.t);
}

/**
 * One record per Schwab order: a later record whose order id an earlier one already has (the same fill booked
 * twice, or a part fill booked on its own) is dropped. Schwab's fills of that order all go on the first record, so
 * the repeat would count the shares again. Ids not in `known` (no Schwab fill for them) are left alone.
 */
export function oneRecordPerOrder<T extends { orderId?: string | number | null }>(trades: T[], known: (id: string) => boolean): T[] {
  const seen = new Set<string>();
  return trades.filter((t) => {
    if (t.orderId == null || t.orderId === "") return true;
    const id = String(t.orderId);
    if (!known(id)) return true;
    if (seen.has(id)) return false;
    seen.add(id);
    return true;
  });
}
