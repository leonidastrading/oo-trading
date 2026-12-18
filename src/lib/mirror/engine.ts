// Inverse mirror engine (server only): polls her Alpaca account, diffs it, and places, queues or simulates the
// opposite trades in my Schwab account. Reuses the app's Schwab login, account selection, quotes and order
// client; every order still passes the order guard (equity only, one account) and STOCK_LIVE_TRADING.
import "server-only";
import { kv } from "../kv";
import { tokenStatus } from "../schwab/tokens";
import { schwabOrder } from "../schwab/trading";
import { heldStocks, stockQuotes, tradingAccount, type TradingAccount } from "../stocks/engine";
import { cachedMinuteBars } from "../schwab/data";
import { schwabGet, withSchwabPriority } from "../schwab/client";
import { alertSoon, alertsConfigured } from "../alerts";
import { cached } from "../cache";
import { normalizeTransactions, type Fill, type SchwabTransaction } from "../realized";
import { etParts } from "../time";
import { herAccount, herFills, herHistory, herPositions, herTarget, type HerDetail } from "./alpaca";
import { clearHerCreds, herCredsVersion, herCredsView, loadHerCreds, saveHerCreds, streamUrlFor, testAlpacaKeys, switchHerCreds, type HerCredsView, type Slot } from "./creds";
import { MirrorConfigError, mirrorConfig, MIRROR_MODES, type MirrorConfig, type MirrorMode } from "./config";
import {
  DEFAULT_EXT_LIMIT_PCT,
  DEFAULT_TICKERS,
  diffPositions,
  emptyLegs,
  legHer,
  type LegKey,
  legKeys,
  isBuyish,
  legTarget,
  oldPairTarget,
  marketSession,
  mirrorOrder,
  parseHHMM,
  parseUniverse,
  pastCutoff,
  absorbHerFills,
  keptHerFills,
  noSkip,
  toggleHerSkip,
  type StatsSkip,
  outsideEntryWindow,
  type EntryWindow,
  type Hops,
  fillDiff,
  pairWithHer,
  foldLine,
  dayTrades,
  type DayTrades,
  herSymbolsPnl,
  pnlSince,
  sizeBuy,
  type FillDiff,
  type Direction,
  type Intent,
  type Legs,
  type MirrorTrade,
  type Positions,
  type SizingConfig,
  type Universe,
  addsFor,
  type HerFill,
  type OrderTrack,
  proportionalStep,
  legShouldHold,
  herOrdersIn,
  orderOutcome,
  ENTRY_MERGE_MS,
  pointsCurve,
  dollarCurve,
  countEntry,
  guardReductions,
  multTarget,
  entryStart,
  fillDays,
  mergeFillDays,
  looseFillFor,
  fillDayKey,
  nearStop,
  takeProfitOrder,
  wantTakeProfits,
  parseStreamFills,
  tpSame,
  tpSideDropped,
  type TpKinds,
  type HerOpenOrder,
  type TpWant,
  type FillDay,
  type PtFill,
  type PricePoint,
  type LegEntry,
  dayAccounts,
  accountDayPl,
  tradeAccount,
  oneRecordPerOrder,
} from "./logic";

const K = {
  state: "mirror:state",
  pending: "mirror:pending",
  log: "mirror:log",
  lock: "mirror:lock",
  orders: (date: string) => `mirror:orders:${date}`,
  trades: "mirror:trades",
  curve: (date: string) => `mirror:curve:${date}`,
  daily: (kind: PnlKind) => `mirror:daily:${kind}`,
  /** Days that mixed her accounts: "date|account" -> my P/L from that account's trades only. */
  dailySplit: (kind: PnlKind) => `mirror:daily-split:${kind}`,
  // Per-day fill summaries, kept after the trade ledger (last TRADES_MAX trades) drops a day's trades.
  fillDays: "mirror:filldays",
  /** date -> the A-book P/L that day of trades left out of the stats (taken off the A-book's day and week). */
  skipPl: "mirror:skip-pl",
};

/** "Live …1234" / "Paper …5678" / "Paper" (env keys, account number not checked). */
const herAccountLabel = (c: MirrorConfig) => `${c.alpacaLive ? "Live" : "Paper"}${c.alpacaAccount ? ` …${c.alpacaAccount}` : ""}`;
const etDate = (at: number) => etParts(at).date;
type PnlKind = "dry" | "live";
const TRADES_MAX = 1000;
const LOG_MAX = 200;
const PENDING_TTL_MS = 5 * 60_000;

export interface MirrorState {
  /** Her last known positions (null until the first run records the baseline). */
  her: Positions | null;
  legs: Legs;
  /** Fills cursor (her last seen transaction_time) and the ids already seen. */
  cursor: string | null;
  seenFills: string[];
  /** Her latest fill price per symbol (for "match" sizing). */
  lastFillPrice: Record<string, number>;
  /** When her latest fill per symbol happened (ms), for the delay. */
  lastFillAt: Record<string, number>;
  /** Mode chosen on the dashboard; wins over MIRROR_MODE. */
  mode: MirrorMode | null;
  lastPollAt: number | null;
  /** The last status line logged (so an unchanged "disabled" / error isn't logged every minute). */
  lastStatus: string | null;
  schwabError: string | null;
  /** Invert (default) or copy her trades. */
  direction: Direction;
  /** Paused: her account isn't read and nothing is placed (the Railway listener disconnects too). */
  paused: boolean;
  /** Extended-hours limit buffer in % (null = default). */
  extLimitPct: number | null;
  /** Size chosen on the dashboard; wins over MIRROR_SIZING. */
  sizing: SizingChoice | null;
  /** Authorized tickers ("AAPL"; old "TQQQ/SQQQ" pairs read as both tickers); null = TQQQ and SQQQ. */
  tickers: string[] | null;
  /** Daily cutoff "HH:MM" (ET, 24h): close the mirror's positions and open nothing new until tomorrow. */
  cutoff: string | null;
  /** The ET date the cutoff last flattened, so it runs once a day. */
  cutoffDoneOn: string | null;
  /** The last time set for the cutoff, kept while it is off so the switch turns it back on at the same time. */
  cutoffLast?: string | null;
  /** Legs the cutoff closed while the A-book still held the position: not re-entered until the A-book is flat there. */
  cutoffOut?: Record<string, true>;
  /** Legs out of line with the A-book: since when, and whether the phone alert went out. */
  mismatch?: Record<string, { since: number; alerted?: boolean }>;
  /** Daily time "HH:MM" (ET, 24h) to cancel the mirror's resting exit orders and place none until tomorrow. */
  ordersCutoff?: string | null;
  ordersCutoffLast?: string | null;
  /** Trades left out of the stats (see StatsSkip). Display only: trading never reads it. */
  statsSkip?: StatsSkip;
  /** The one-time Dec 16 leave-out has run. */
  statsSeed1216?: boolean;
  /** Entry window (ET): open and add only between these times; closes always follow her. Null = any time. */
  entryWindow?: EntryWindow | null;
  /** Her recent orders (by Alpaca order id): filled so far and shares sized for them. */
  herOrders: Record<string, OrderTrack>;
  /** Per leg, the entry it was opened at (proportional sizing). */
  legEntry: Record<string, LegEntry>;
  /** Per leg: don't retry a failed catch-up order before this time (ms). */
  legRetryAt: Record<string, number>;
  /** Her recent fills (symbol, side, time), kept a few minutes: evidence that a smaller position of hers is real. */
  herRecent?: { symbol: string; side: string; at: number }[];
  /** Since when a smaller reading of hers has been held back for lack of a fill behind it (see guardReductions). */
  herHeldSince?: Record<string, number>;
  /** Dollar caps set on the dashboard (0 = no cap); missing = MAX_ORDER_DOLLARS / MAX_POSITION_DOLLARS. */
  caps?: { order: number; position: number } | null;
  /** Set once the counts were moved from the old pair rule (her long TQQQ -> long SQQQ) to same-ticker trading. */
  sameTicker?: boolean;
  /** What that move did, logged by the next poll. */
  migrationNote?: string;
  /** "Take-profit at her stop" (off unless switched on): a limit order of mine waits at Schwab at her stop price. */
  stopTp?: boolean;
  /** Copy her profit-target limits as stop orders of mine at the same price (invert). */
  targetStop?: boolean;
  /** Those take-profits now at Schwab, one per symbol. */
  tp?: Record<string, TpOrder>;
  /** Legs a take-profit closed while she still held: not opened again until her position changes (leg → hers then). */
  tpHold?: Record<string, number>;
  /** Legs whose take-profit part-filled while she was still in: the rest of the limit is cancelled and the leg
   *  closed at market (leg → her stop price), then the leg waits like tpHold. */
  tpRest?: Record<string, number>;
  /** Every take-profit order id placed and not yet seen ended at Schwab, so one the mirror lost track of is cancelled. */
  tpPlaced?: string[];
}

/** A take-profit limit of mine at Schwab (id null in a dry run: only logged). */
export interface TpOrder {
  id: string | null;
  symbol: string;
  leg: string;
  side: "BUY_TO_COVER" | "SELL";
  /** My limit (take-profit) at her stop's price, or null. */
  price: number | null;
  /** My stop at her profit target's price, or null. With both, `id` is the OCO order holding the two. */
  stopPx?: number | null;
  shares: number;
  /** Shares of it filled so far (already taken off the leg): both sides together, and by the stop side. */
  filled: number;
  filledStop?: number;
  stopId: string;
  targetId?: string | null;
  /** The OCO's two orders at Schwab (from its first read), cancelled one by one too. */
  kids?: string[];
  /** When its wanted form lost one side (her bracket ending): kept as is for TP_DROP_GRACE_MS. */
  dropAt?: number;
  at: number;
  dry: boolean;
}

export type SizingChoice = { mode: "shares"; shares: number } | { mode: "multiplier"; multiplier: number };

export interface Pending {
  id: string;
  intent: Intent;
  herPrice: number | null;
  herFillAt?: number | null;
  createdAt: number;
  expiresAt: number;
}

export interface LogLine {
  at: number;
  level: "info" | "trade" | "warn" | "error";
  text: string;
}


const store = () => kv();
const fresh = (): MirrorState => ({ her: null, legs: emptyLegs(), cursor: null, seenFills: [], lastFillPrice: {}, lastFillAt: {}, mode: null, lastPollAt: null, lastStatus: null, schwabError: null, direction: "invert", paused: false, sizing: null, extLimitPct: null, tickers: null, cutoff: null, cutoffDoneOn: null, herOrders: {}, legEntry: {}, legRetryAt: {} });

async function loadState(): Promise<MirrorState> {
  const s = await store().get<MirrorState | string>(K.state);
  const v = typeof s === "string" ? (JSON.parse(s) as MirrorState) : s;
  const st: MirrorState = { ...fresh(), ...(v ?? {}), legs: { ...emptyLegs(), ...(v?.legs ?? {}) } };
  if (!st.sameTicker) toSameTicker(st, !v);
  return st;
}

/**
 * Move the mirror's counts from the old pair rule (invert her long TQQQ -> long SQQQ) to same-ticker trading
 * (her long TQQQ -> short TQQQ). Legs that hold the same thing either way keep their count; a leg that held the
 * pair's other ticker can't be carried over: it's set to 0 and the mirror pauses so those shares are closed by
 * hand (or the counts corrected) before it trades again.
 */
function toSameTicker(st: MirrorState, isNew: boolean) {
  st.sameTicker = true;
  const pairs: Record<string, string> = {};
  for (const e of st.tickers ?? ["TQQQ/SQQQ"]) {
    const [a, b] = e.toUpperCase().split("/");
    if (a && b) {
      pairs[a] = b;
      pairs[b] = a;
    }
  }
  if (st.tickers) st.tickers = parseUniverse(st.tickers).entries;
  if (isNew) return;
  const u = universeOf(st);
  const moved: string[] = [];
  for (const [leg, n] of Object.entries(st.legs)) {
    if (!(n > 0)) continue;
    const was = oldPairTarget(leg, st.direction, pairs);
    const now = legTarget(leg, st.direction, u);
    if (was.symbol === now.symbol && was.short === now.short) continue;
    moved.push(`${n} ${was.symbol}${was.short ? " short" : ""} (leg ${leg})`);
    st.legs[leg] = 0;
    delete st.legEntry?.[leg];
  }
  if (moved.length) {
    st.paused = true;
    st.migrationNote = `Switched to trading A-book exact ticker (short when the A-book is long). The mirror held ${moved.join(", ")} under the old pair rule: those counts were set to 0 and the mirror is PAUSED. Close those shares in Schwab (or correct the counts), then resume.`;
  } else st.migrationNote = "Switched to trading A-book exact ticker: short when the A-book is long (invert), long when the A-book is short.";
}
const saveState = (s: MirrorState) => {
  // An entry only means something while its leg holds shares.
  for (const leg of Object.keys(s.legEntry ?? {})) if (!((s.legs[leg] ?? 0) > 0)) delete s.legEntry[leg];
  return store().set(K.state, JSON.stringify(s));
};
async function loadPending(): Promise<Pending[]> {
  const p = await store().get<Pending[] | string>(K.pending);
  return (typeof p === "string" ? (JSON.parse(p) as Pending[]) : p) ?? [];
}
const savePending = (p: Pending[]) => store().set(K.pending, JSON.stringify(p));
export async function loadLog(): Promise<LogLine[]> {
  const l = await store().get<LogLine[] | string>(K.log);
  return (typeof l === "string" ? (JSON.parse(l) as LogLine[]) : l) ?? [];
}

/** Collects log lines during a run and writes them once (newest first, last 200 kept). */
class Logger {
  lines: LogLine[] = [];
  add(text: string, level: LogLine["level"] = "info") {
    this.lines.push({ at: Date.now(), level, text });
  }
  async flush() {
    if (!this.lines.length) return;
    const log = await loadLog();
    for (const l of this.lines) foldLine(log, l);
    await store().set(K.log, JSON.stringify(log.slice(0, LOG_MAX)));
    this.lines = [];
  }
}

/** Run `fn` holding the mirror lock (~50 s), so overlapping polls / approvals can't double-trade. */
async function withMirrorLock<T>(fn: () => Promise<T>): Promise<T | { busy: true }> {
  const ok = await store().set(K.lock, String(Date.now()), { px: 50_000, nx: true });
  if (!ok) return { busy: true };
  try {
    return await withSchwabPriority(fn);
  } finally {
    await store().del(K.lock);
  }
}

/** Clock for market hours; a fixed test time only with the local Alpaca mock. */
const sessionNow = () => (process.env.MIRROR_ALPACA_MOCK === "1" && process.env.STOCKS_FAKE_NOW ? Date.parse(process.env.STOCKS_FAKE_NOW) : Date.now());

const formatSince = (t: number) => new Date(t).toLocaleTimeString("en-US", { timeZone: "America/New_York", hour: "numeric", minute: "2-digit" }) + " ET";
const isAuthError = (e: unknown) => /reconnect|refresh token|invalid_grant|unauthorized|401|login/i.test((e as Error)?.message ?? "");
const modeOf = (s: MirrorState, c: MirrorConfig): MirrorMode => s.mode ?? c.envMode;
const universeOf = (s: MirrorState): Universe => {
  try {
    return parseUniverse(s.tickers ?? DEFAULT_TICKERS);
  } catch {
    return parseUniverse(DEFAULT_TICKERS);
  }
};
/** Symbols the mirror still holds shares of (from its legs), with the legs behind each. */
function heldBySymbol(s: MirrorState, u: Universe): Map<string, { symbol: string; short: boolean; shares: number; legs: string[] }> {
  const m = new Map<string, { symbol: string; short: boolean; shares: number; legs: string[] }>();
  for (const [leg, n] of Object.entries(s.legs)) {
    if (!(n > 0)) continue;
    const t = legTarget(leg, s.direction, u);
    const key = `${t.symbol}|${t.short ? "short" : "long"}`;
    const e = m.get(key) ?? { symbol: t.symbol, short: t.short, shares: 0, legs: [] };
    e.shares += n;
    e.legs.push(leg);
    m.set(key, e);
  }
  return m;
}
const today = () => etParts(Date.now()).date;

async function ordersToday(): Promise<number> {
  return Number((await store().get<number | string>(K.orders(today()))) ?? 0);
}
async function countOrder() {
  await store().incr(K.orders(today()), 3 * 86_400);
}

async function myHeld(acct: TradingAccount, symbol: string): Promise<number> {
  const held = await heldStocks(acct, true);
  return held.find((h) => h.symbol === symbol)?.qty ?? 0;
}

/** The sizing in force: the dashboard's choice over the env's, with the env's caps either way. */
const sizingOf = (s: MirrorState, c: MirrorConfig): SizingConfig => {
  const z: SizingConfig = !s.sizing ? c.sizing : s.sizing.mode === "shares" ? { ...c.sizing, mode: "shares", shares: s.sizing.shares } : { ...c.sizing, mode: "multiplier", multiplier: s.sizing.multiplier };
  if (!s.caps) return z;
  // 0 = no cap.
  return { ...z, maxOrderDollars: s.caps.order > 0 ? s.caps.order : Infinity, maxPositionDollars: s.caps.position > 0 ? s.caps.position : Infinity };
};
const capLabel = (n: number, what: string) => (Number.isFinite(n) ? `$${n.toLocaleString("en-US")} ${what}` : `no ${what} limit`);

const sizingLabel = (z: SizingConfig) =>
  z.mode === "shares" ? `${z.shares} share${z.shares === 1 ? "" : "s"} when the A-book opens, then in proportion` : z.mode === "multiplier" ? `A-book shares × ${z.multiplier}` : z.mode === "match" ? `match A-book dollars × ${z.ratio}` : `$${z.fixedDollars} when the A-book opens, then in proportion`;

// ---- Trade ledger and P/L ----

async function loadTrades(): Promise<MirrorTrade[]> {
  const t = await store().get<MirrorTrade[] | string>(K.trades);
  return (typeof t === "string" ? (JSON.parse(t) as MirrorTrade[]) : t) ?? [];
}
/** A ledger trade's key for leaving it out of the stats: its Schwab order id (a dry-run trade: its time). */
const tradeKey = (t: Pick<MirrorTrade, "orderId" | "at">) => (t.orderId ? String(t.orderId) : `t${t.at}`);
/** The A-book's shares on a leg's side: its long for "X+", its short for "X-". */
const herSideOf = (leg: string, positions: Positions) => Math.max(0, (leg.endsWith("+") ? 1 : -1) * (positions[legHer(leg)] ?? 0));
const skipOf = (s: MirrorState): StatsSkip => ({ ...noSkip(), ...(s.statsSkip ?? {}) });
/** The trade ledger as the stats count it: without my orders left out of the stats. */
async function statTrades(s: MirrorState): Promise<MirrorTrade[]> {
  const skip = new Set(skipOf(s).mine);
  const all = await loadTrades();
  return skip.size ? all.filter((t) => !skip.has(tradeKey(t))) : all;
}
async function recordTrade(t: MirrorTrade) {
  const all = await loadTrades();
  await store().set(K.trades, JSON.stringify([...all, t].slice(-TRADES_MAX)));
}

/** Midnight ET today (ms) and this week's Monday (ET date). */
function etBounds(now = Date.now()) {
  const p = etParts(now);
  const dayStart = now - (p.minutesOfDay * 60 + p.second) * 1000 - (now % 1000);
  const back = (new Date(`${p.date}T12:00:00Z`).getUTCDay() + 6) % 7;
  const monday = new Date(Date.parse(`${p.date}T12:00:00Z`) - back * 86_400_000).toISOString().slice(0, 10);
  return { date: p.date, dayStart, monday };
}

async function marks(symbols: string[]): Promise<{ last: Record<string, number>; prev: Record<string, number | null> }> {
  const syms = [...new Set(symbols)];
  const q = syms.length ? await stockQuotes(syms) : {};
  const last: Record<string, number> = {};
  const prev: Record<string, number | null> = {};
  for (const sym of syms) {
    const v = q[sym]?.last;
    if (v) last[sym] = v;
    prev[sym] = q[sym]?.prevClose ?? null;
  }
  return { last, prev };
}

/** My actual Schwab fills today in these tickers (every one, the mirror's or not), oldest first. */
async function mySchwabFills(acct: TradingAccount, dayStart: number, symbols: string[]): Promise<Fill[]> {
  const res = await cached(`mirror:myfills:${acct.hash.slice(-8)}`, 30_000, async () => {
    const raw = await schwabGet<SchwabTransaction[]>(`/trader/v1/accounts/${acct.hash}/transactions`, {
      startDate: new Date(dayStart).toISOString(),
      endDate: new Date().toISOString(),
      types: "TRADE",
    });
    return Array.isArray(raw) ? raw : [];
  });
  if (!res.data) throw new Error(res.error ?? "Couldn't read Schwab transactions");
  return normalizeTransactions(res.data)
    .filter((f) => f.assetType !== "OPTION" && symbols.includes(f.symbol) && f.time >= dayStart && f.qty !== 0)
    .sort((a, b) => a.time - b.time);
}

/**
 * My P/L today in these tickers as Schwab counts it (fees aside): what I held at the last close (Schwab's
 * previous-session quantity, remembered for the day) plus today's fills. My positions now are never set against
 * fills read at another moment (they're cached separately), which made the line jump right after a trade.
 */
async function mySchwabToday(symbols: string[], dayStart: number, last: Record<string, number>, prev: Record<string, number | null>): Promise<{ pl: number; fills: Fill[]; start: Positions }> {
  const acct = await tradingAccount();
  const skip = new Set(skipOf(await loadState()).mine);
  const [allFills, held] = await Promise.all([mySchwabFills(acct, dayStart, symbols), heldStocks(acct)]);
  // Orders left out of the stats: their fills don't count (leave out both sides of a trade, or the P/L is off).
  const fills = skip.size ? allFills.filter((f) => !skip.has(String(f.orderId))) : allFills;
  const key = `mirror:mystart:${etBounds().date}`;
  const saved = ((await store().get<Positions>(key)) ?? {}) as Positions;
  const start: Positions = { ...saved };
  let changed = false;
  for (const h of held) {
    if (!symbols.includes(h.symbol) || h.prevQty === undefined) continue;
    if (start[h.symbol] !== h.prevQty) changed = true;
    start[h.symbol] = h.prevQty;
  }
  if (changed) await store().set(key, start, { px: 3 * 86_400_000 });
  const now: Positions = {};
  for (const sym of new Set([...Object.keys(start), ...fills.map((f) => f.symbol)])) {
    now[sym] = (start[sym] ?? 0) + fills.filter((f) => f.symbol === sym).reduce((n, f) => n + f.qty, 0);
  }
  const pl = herSymbolsPnl(now, fills.map((f) => ({ side: f.qty > 0 ? "buy" : "sell", qty: Math.abs(f.qty), symbol: f.symbol, price: f.price })), last, prev);
  return { pl, fills, start };
}

interface CurvePoint {
  t: number;
  dry: number;
  live: number;
}
async function loadCurve(date: string): Promise<CurvePoint[]> {
  const c = await store().get<CurvePoint[] | string>(K.curve(date));
  return (typeof c === "string" ? (JSON.parse(c) as CurvePoint[]) : c) ?? [];
}

/** Each poll while the market is open: one P/L point for today's curve, and today's total for the week. */
/** One P/L point; `throttle` (the frequent position checks) adds at most one a minute. */
async function samplePnl(throttle = false): Promise<void> {
  if (marketSession(sessionNow()) === "closed") return;
  const { date, dayStart } = etBounds();
  const curve = await loadCurve(date);
  if (throttle && curve.length && Date.now() - curve[curve.length - 1].t < 55_000) return;
  const trades = await statTrades(await loadState());
  const traded = [...new Set(trades.map((t) => t.symbol))];
  const open = traded.some((sym) => trades.filter((t) => t.symbol === sym).reduce((n, t) => n + (t.side === "BUY" ? t.shares : -t.shares), 0) !== 0);
  if (!open && !trades.some((t) => t.at >= dayStart)) return;
  const syms = [...new Set([...universeOf(await loadState()).symbols, ...traded])];
  const { last, prev } = await marks(syms);
  let live = pnlSince(trades.filter((t) => !t.dry), dayStart, last, prev);
  if (trades.some((t) => !t.dry)) {
    try {
      live = (await mySchwabToday(syms, dayStart, last, prev)).pl;
    } catch {
      // Schwab unreachable: the mirror's own record for this point.
    }
  }
  const point: CurvePoint = { t: Date.now(), dry: pnlSince(trades.filter((t) => t.dry), dayStart, last, prev), live };
  await store().set(K.curve(date), JSON.stringify([...curve, point].slice(-1500)), { px: 8 * 86_400_000 });
  await store().hset(K.daily("dry"), date, point.dry);
  await store().hset(K.daily("live"), date, point.live);
  // A day that mixed her accounts (switched mid-day): also each account's share, for the per-account stats.
  for (const kind of ["dry", "live"] as const) {
    const mine = trades.filter((t) => t.dry === (kind === "dry"));
    const owners = dayAccounts(mine, date, etDate);
    if (owners.length < 2) continue;
    for (const a of owners) await store().hset(K.dailySplit(kind), `${date}|${a}`, pnlSince(mine.filter((t) => tradeAccount(t) === a), dayStart, last, prev));
  }
}

interface Ctx {
  c: MirrorConfig;
  sizing: SizingConfig;
  s: MirrorState;
  log: Logger;
  mode: MirrorMode;
  /** Step times so far in this check (saved on each trade it places). */
  hops?: Hops;
  /** Schwab orders sent in this check, by symbol: a resting exit waits for that order to fill. */
  sent?: Record<string, string>;
}

/**
 * Carry out one intent in the given mode. dry_run: log it with a real quote and update the legs as if filled.
 * approve: queue it (sized again with a fresh quote when approved). auto: place it now.
 */
async function execute(ctx: Ctx, intent: Intent, herPrice: number | null, mode: MirrorMode, herFillAt: number | null = null): Promise<boolean> {
  const { s, log } = ctx;
  const label = `${intent.side} ${intent.symbol} (leg ${intent.leg}; ${intent.why})`;
  const session = marketSession(sessionNow());
  if (session === "closed") {
    log.add(`Market closed: skipped ${label}`, "warn");
    return false;
  }
  if (mode === "approve") {
    const pending = await loadPending();
    pending.push({ id: `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`, intent, herPrice, herFillAt, createdAt: Date.now(), expiresAt: Date.now() + PENDING_TTL_MS });
    await savePending(pending);
    log.add(`Waiting for approval (5 min): ${label}${intent.shares ? `, ${intent.shares} sh` : ""}`, "trade");
    return false;
  }
  // A take-profit of mine waiting in this symbol goes first (confirmed), so the two can't both fill.
  if (s.tp?.[intent.symbol]) {
    const before = s.legs[intent.leg] ?? 0;
    if (!(await tpBeforeOrder(ctx, intent.symbol, !intent.open, herFillAt))) {
      log.add(`Skipped ${label}: the take-profit in ${intent.symbol} isn't confirmed cancelled yet (retried on the next check)`, "error");
      return false;
    }
    const byTp = before - (s.legs[intent.leg] ?? 0);
    if (!intent.open && byTp > 0 && intent.shares !== null) {
      const rest = Math.max(0, intent.shares - byTp);
      if (rest === 0) {
        log.add(`Your take-profit already closed ${byTp} ${intent.symbol}: nothing left for ${label}`, "trade");
        return true;
      }
      intent = { ...intent, shares: rest, why: `${intent.why}; ${byTp} closed by the take-profit` };
    }
  }
  let acct: TradingAccount;
  let bid = 0;
  let ask = 0;
  let held = 0;
  let herNow: number | null = null;
  let shortable: boolean | null = null;
  let htb: boolean | null = null;
  let htbRate: number | null = null;
  let schwabRead: number | undefined;
  let accepted: number | undefined;
  try {
    acct = await tradingAccount();
    // Quote and my position at once (each ~250 ms): every millisecond here is time behind her fill.
    const [quotes, heldNow] = await Promise.all([stockQuotes([intent.symbol, intent.herSymbol]), myHeld(acct, intent.symbol)]);
    const q = quotes[intent.symbol];
    herNow = quotes[intent.herSymbol]?.last ?? null;
    shortable = q?.shortable ?? null;
    htb = q?.hardToBorrow ?? null;
    htbRate = q?.htbRate ?? null;
    bid = q?.bid ?? q?.last ?? 0;
    ask = q?.ask ?? q?.last ?? 0;
    held = heldNow; // my position, read right before the order
    s.schwabError = null;
    schwabRead = Date.now();
  } catch (e) {
    const msg = (e as Error).message;
    s.schwabError = isAuthError(e) ? "Schwab login expired: reconnect on the Settings page" : msg;
    log.add(`${isAuthError(e) ? "Schwab login expired, reconnect in Settings" : `Schwab error: ${msg}`}. Skipped ${label}`, "error");
    return false;
  }
  let shares: number;
  if (intent.open) {
    // Never let an opening order net against the other side of my own position (a buy would cover my short,
    // a short sale would sell my long).
    if (mode !== "dry_run" && (intent.short ? held > 0 : held < 0)) {
      log.add(`Skipped ${label}: you're ${held > 0 ? "long" : "short"} ${Math.abs(held)} ${intent.symbol} in Schwab, so this would ${intent.short ? "sell your long" : "cover your short"} instead`, "warn");
      return false;
    }
    if (intent.short && shortable === false) {
      log.add(`Skipped ${label}: Schwab says ${intent.symbol} can't be shorted`, "warn");
      return false;
    }
    if (intent.short && htb) log.add(`${intent.symbol} is hard-to-borrow${htbRate ? ` (borrow fee ${htbRate}% a year)` : ""}: Schwab may reject the short or charge a borrow fee`, "warn");
    const sz: SizingConfig = intent.fixedShares ? { ...ctx.sizing, mode: "shares", shares: intent.fixedShares } : ctx.sizing;
    const z = sizeBuy(sz, intent.short ? bid : ask, intent.herShares, herPrice, intent.short ? Math.max(-held, 0) : Math.max(held, 0), { adds: intent.fixedShares ? 1 : intent.adds, multShares: intent.multShares });
    if (z.shares === 0) {
      log.add(`Skipped ${label}: ${z.why}`, "warn");
      return false;
    }
    shares = z.shares;
    if (z.why) log.add(`${intent.symbol} size ${z.why}`);
  } else {
    // A close only takes off shares the mirror opened (the leg), and never more than Schwab says I hold on that
    // side. In a dry run the legs are simulated, so only the leg limits it.
    const have = intent.short ? Math.max(-held, 0) : Math.max(held, 0);
    shares = mode === "dry_run" ? (intent.shares ?? 0) : Math.min(intent.shares ?? 0, have);
    if (shares <= 0) {
      // The shares the leg counts aren't in Schwab any more (sold by hand, or never filled): stop counting them.
      if (/[+-]$/.test(intent.leg) && (s.legs[intent.leg] ?? 0) > 0) {
        s.legs[intent.leg] = 0;
        log.add(`Skipped ${label}: Schwab shows ${held} ${intent.symbol}, so leg ${intent.leg} is set to 0`, "warn");
      } else log.add(`Skipped ${label}: Schwab shows ${held} ${intent.symbol}`, "warn");
      return false;
    }
  }
  const order = mirrorOrder(intent.side, intent.symbol, shares, session, bid, ask, s.extLimitPct ?? DEFAULT_EXT_LIMIT_PCT);
  const how = session === "regular" ? "at market" : `limit ${order.price} (extended hours)`;
  let orderId: string | null = null;
  if (mode === "dry_run") {
    log.add(`DRY RUN — would ${intent.side} ${shares} ${intent.symbol} ${how} · bid ${bid} / ask ${ask} · leg ${intent.leg}; ${intent.why}`, "trade");
  } else {
    try {
      const r = await schwabOrder("POST", `/trader/v1/accounts/${acct.hash}/orders`, order);
      orderId = r.orderId ?? null;
      if (orderId) (ctx.sent ??= {})[intent.symbol] = orderId;
      accepted = Date.now();
      log.add(`Sent ${intent.side} ${shares} ${intent.symbol} ${how} · Schwab order ${r.orderId ?? "(no id)"} · account ••${acct.last4} · leg ${intent.leg}; ${intent.why}`, "trade");
    } catch (e) {
      const msg = (e as Error).message;
      if (isAuthError(e)) s.schwabError = "Schwab login expired: reconnect on the Settings page";
      log.add(`Order refused (${intent.side} ${shares} ${intent.symbol}): ${isAuthError(e) ? "Schwab login expired, reconnect in Settings" : msg}`, "error");
      await alertSoon("mirror-order-refused", "Mirror order NOT placed", `${intent.side.replace(/_/g, " ")} ${shares} ${intent.symbol} was refused: ${isAuthError(e) ? "Schwab login expired, reconnect in Settings" : msg.slice(0, 200)}. The mirror retries on its next check; check Schwab if it keeps failing.`, { throttleMs: 60_000, high: true });
      return false;
    }
  }
  await countOrder();
  const price = session === "regular" ? (isBuyish(intent.side) ? ask : bid) : Number(order.price);
  await recordTrade({ at: Date.now(), side: isBuyish(intent.side) ? "BUY" : "SELL", instruction: intent.side, symbol: intent.symbol, shares, price, dry: mode === "dry_run", leg: intent.leg, why: intent.why, orderId, herSymbol: intent.herSymbol, herShares: intent.herShares, herPrice, herFillAt, herNow, herAccount: herAccountLabel(ctx.c), hops: ctx.hops ? { ...ctx.hops, schwabRead, accepted } : undefined });
  if (/[+-]$/.test(intent.leg)) {
    s.legs[intent.leg] = Math.max(0, (s.legs[intent.leg] ?? 0) + (intent.open ? shares : -shares));
    if (intent.open && intent.entry) {
      const e = intent.entry;
      s.legEntry[intent.leg] = { order: e.order, herLot: e.herLot, mine: shares, at: e.at, orders: e.orders ?? (e.order ? [e.order] : []), lot: (e.orders ?? []).length || e.order ? {} : undefined, peak: e.herLot };
    }
  }
  return true;
}

// ---- Take-profit at her stop ----
// With the setting on (invert, regular hours, auto or dry run), each position of hers with a protective stop gets
// a limit order of mine waiting at Schwab at that price: her stop is my take-profit, filled with no copy delay.
// It moves, resizes and goes away with her stop. Before any other order of mine in that symbol it is cancelled
// and Schwab has confirmed it, so the two can never both fill.

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const tpPrices = (t: Pick<TpOrder, "price" | "stopPx">) => [t.price != null ? `limit ${t.price.toFixed(2)}` : "", t.stopPx != null ? `stop ${t.stopPx.toFixed(2)}` : ""].filter(Boolean).join(" / ");
const tpLabel = (t: Pick<TpOrder, "side" | "shares" | "symbol" | "price" | "stopPx">) => `${t.side.replace(/_/g, " ")} ${t.shares} ${t.symbol} ${tpPrices(t)}${t.price != null && t.stopPx != null ? " (OCO)" : ""}`;
/** What it follows, for the log: "at A-book stop" / "at A-book profit target" / both. */
const tpAt = (t: Pick<TpOrder, "price" | "stopPx">) => [t.price != null ? "A-book stop" : "", t.stopPx != null ? "A-book profit target" : ""].filter(Boolean).join(" and ");
const tpKinds = (s: MirrorState): TpKinds => ({ limit: !!s.stopTp, stop: !!s.targetStop });
const tpWant = (s: MirrorState, positions: Positions, herOpen: HerOpenOrder[], u: Universe) => wantTakeProfits(positions, herOpen, s.legs, s.direction, u, s.tpHold ?? {}, tpKinds(s));

/** Her protective stop orders count only with the setting on, in invert, while orders can rest at Schwab. */
function tpActive(s: MirrorState, mode: MirrorMode): boolean {
  return (!!s.stopTp || !!s.targetStop) && !s.paused && s.direction === "invert" && (mode === "auto" || mode === "dry_run") && marketSession(sessionNow()) === "regular" && !pastCutoff(sessionNow(), s.cutoff) && !pastCutoff(sessionNow(), s.ordersCutoff ?? null);
}

/** A fill of my resting exit (its limit side, or its stop side): off the leg, into the trade ledger. */
async function tpFilled(s: MirrorState, log: Logger, c: MirrorConfig, t: TpOrder, side: "limit" | "stop", filledNow: number, avg: number | null, orderId?: string | null) {
  const before = side === "stop" ? (t.filledStop ?? 0) : t.filled - (t.filledStop ?? 0);
  const delta = filledNow - before;
  if (!(delta > 0)) return;
  t.filled += delta;
  if (side === "stop") t.filledStop = filledNow;
  s.legs[t.leg] = Math.max(0, (s.legs[t.leg] ?? 0) - delta);
  const herPx = (side === "stop" ? t.stopPx : t.price) ?? 0;
  const px = avg ?? herPx;
  const what = side === "stop" ? `stop at A-book profit target ${herPx.toFixed(2)}` : `take-profit at A-book stop ${herPx.toFixed(2)}`;
  log.add(`${side === "stop" ? "Stop" : "Take-profit"} filled: ${t.side.replace(/_/g, " ")} ${delta} ${t.symbol} @ ${px} (${side === "stop" ? "A-book profit target" : "A-book stop"} ${herPx.toFixed(2)}) · Schwab order ${t.id}`, "trade");
  const fillAt = s.lastFillAt[t.symbol] ?? null;
  await recordTrade({ at: Date.now(), checked: true, side: t.side === "SELL" ? "SELL" : "BUY", instruction: t.side, symbol: t.symbol, shares: delta, price: px, dry: false, leg: t.leg, why: what, orderId: orderId || t.id, herSymbol: t.symbol, herPrice: herPx, herFillAt: fillAt !== null && Date.now() - fillAt < 10_000 ? fillAt : null, herAccount: herAccountLabel(c) });
  const herSym = legHer(t.leg);
  // Closed while she is still in (her order hasn't filled): don't buy it back until her position changes.
  if (!(s.legs[t.leg] > 0) && s.her && (s.her[herSym] ?? 0) !== 0) (s.tpHold ??= {})[t.leg] = s.her[herSym];
  // Only part of it filled: it's hit, so the rest of the leg goes too (see tpFinish).
  else if (s.legs[t.leg] > 0) (s.tpRest ??= {})[t.leg] = herPx;
}

/**
 * A take-profit that part-filled: cancel what's left of the limit (confirmed), close the rest of the leg at market,
 * and keep the leg closed until her position changes (as after a full fill). False = couldn't confirm the cancel.
 */
async function tpFinish(ctx: Ctx, leg: string, positions: Positions, u: Universe): Promise<boolean> {
  const { s, log, c, mode } = ctx;
  const stop = s.tpRest?.[leg];
  if (stop === undefined) return true;
  const { symbol, short } = legTarget(leg as LegKey, s.direction, u);
  if (s.tp?.[symbol]?.leg === leg && !(await tpCancel(s, log, c, symbol, "part of it filled: the rest goes at market"))) return false;
  delete s.tpRest![leg];
  const her = legHer(leg);
  const herPos = positions[her] ?? 0;
  const left = s.legs[leg] ?? 0;
  const herSide = Math.max(0, leg.endsWith("+") ? herPos : -herPos);
  if (left > 0 && herSide > 0 && mode !== "approve") {
    await execute(ctx, { leg: leg as LegKey, short, symbol, herShares: herSide, herSymbol: her, was: herSide, is: herSide, side: short ? "BUY_TO_COVER" : "SELL", open: false, shares: left, why: `take-profit rest at market (resting exit at ${stop.toFixed(2)} part filled)` }, stop, mode, null);
  }
  if (!(s.legs[leg] > 0) && herSide > 0) (s.tpHold ??= {})[leg] = herPos;
  return true;
}

/** Read one take-profit at Schwab: book any new fill; true once it is no longer working (and it's dropped). */
async function tpSync(s: MirrorState, log: Logger, c: MirrorConfig, acct: TradingAccount, sym: string, cancelling = false): Promise<boolean> {
  const t = s.tp?.[sym];
  if (!t) return true;
  if (t.dry || !t.id) return false;
  type O = { orderId?: number | string; orderType?: string; status?: string; statusDescription?: string; filledQuantity?: number; orderActivityCollection?: { executionLegs?: { price?: number; quantity?: number }[] }[]; childOrderStrategies?: O[] };
  let o: O | null;
  try {
    o = (await schwabOrder<O>("GET", `/trader/v1/accounts/${acct.hash}/orders/${t.id}`)).data;
  } catch (e) {
    if (/\b404\b|not found/i.test((e as Error).message)) {
      // Schwab can briefly not find an order it just accepted: keep it. Older: drop it here; the sweep
      // (tpSweep) keeps checking that id and cancels it if it turns out to be working.
      if (!cancelling && Date.now() - t.at < 120_000) return false;
      log.add(`Take-profit ${tpLabel(t)} (Schwab order ${t.id}) not found at Schwab: dropped; it's re-checked and cancelled if it shows up working`, "warn");
      delete s.tp![sym];
      return true;
    }
    throw e;
  }
  // An OCO is its two orders (limit and stop); a single order is itself.
  const kids = o?.childOrderStrategies?.length ? o.childOrderStrategies : [o ?? {}];
  if (o?.childOrderStrategies?.length) t.kids = kids.map((k) => String(k.orderId ?? "")).filter(Boolean);
  for (const k of kids) {
    const ex = (k.orderActivityCollection ?? []).flatMap((a) => a.executionLegs ?? []);
    const q = ex.reduce((n, l) => n + (l.quantity ?? 0), 0);
    const avg = q > 0 ? Math.round((ex.reduce((n, l) => n + (l.price ?? 0) * (l.quantity ?? 0), 0) / q) * 100) / 100 : null;
    const side = String(k.orderType ?? "").toUpperCase().startsWith("STOP") || (t.price == null && t.stopPx != null) ? "stop" : "limit";
    // Schwab books the fill under this order (for an OCO, the side that filled): the P/L view finds it by that id.
    await tpFilled(s, log, c, t, side, Number(k.filledQuantity ?? q) || 0, avg, k.orderId != null ? String(k.orderId) : null);
  }
  // Only a final status ends it (for an OCO, both of its orders): anything else may still fill.
  const ended = o?.childOrderStrategies?.length ? kids.every((k) => ENDED_STATUSES.has(String(k.status ?? ""))) : ENDED_STATUSES.has(String(o?.status ?? ""));
  if (ended) {
    const st = kids.map((k) => String(k.status ?? "")).join(" / ");
    const why = kids.map((k) => k.statusDescription).filter(Boolean).join("; ");
    // Ended at Schwab's end, not by a cancel of the mirror's (e.g. rejected): say so, it's re-placed if still wanted.
    if (!cancelling && !kids.some((k) => k.status === "FILLED")) log.add(`Take-profit ${tpLabel(t)} (Schwab order ${t.id}) ended at Schwab: ${st}${why ? ` (${why})` : ""}`, "warn");
    delete s.tp![sym];
    s.tpPlaced = (s.tpPlaced ?? []).filter((x) => x.replace(/^~/, "") !== t.id);
    return true;
  }
  return false;
}

/**
 * Take-profit orders placed but no longer tracked (lost track of, or from before a restart): cancel any still
 * working, and flag any that filled (the mirror's share counts didn't see it). Ended ones are forgotten.
 */
async function tpSweep(s: MirrorState, log: Logger): Promise<void> {
  if (s.tpPlaced === undefined) {
    // First run: today's take-profits from the log (marked ~: most filled or were cancelled as tracked, so a fill
    // of one of these isn't flagged).
    const { dayStart } = etBounds();
    s.tpPlaced = [...new Set((await loadLog()).filter((l) => l.at >= dayStart).map((l) => l.text.match(/^Take-profit placed: .* Schwab order (\d+)/)?.[1]).filter((x): x is string => !!x))].map((x) => `~${x}`);
  }
  const tracked = new Set(Object.values(s.tp ?? {}).map((t) => t.id));
  const loose = s.tpPlaced.filter((x) => !tracked.has(x.replace(/^~/, "")));
  if (!loose.length) return;
  const acct = await tradingAccount();
  for (const entry of loose) {
    const id = entry.replace(/^~/, "");
    const drop = () => (s.tpPlaced = (s.tpPlaced ?? []).filter((x) => x !== entry));
    try {
      type O = { status?: string; filledQuantity?: number; orderLegCollection?: { instruction?: string; quantity?: number; instrument?: { symbol?: string } }[]; price?: number };
      const o = (await schwabOrder<O>("GET", `/trader/v1/accounts/${acct.hash}/orders/${id}`)).data;
      const st = String(o?.status ?? "");
      const leg = o?.orderLegCollection?.[0];
      const what = `${String(leg?.instruction ?? "").replace(/_/g, " ")} ${leg?.quantity ?? "?"} ${leg?.instrument?.symbol ?? ""}${o?.price ? ` limit ${o.price}` : " (OCO or stop)"}`;
      if (ENDED_STATUSES.has(st)) {
        if (!entry.startsWith("~") && Number(o?.filledQuantity) > 0 && st === "FILLED") log.add(`A take-profit order the mirror had lost track of FILLED: ${what} (Schwab order ${id}). Check Schwab and the mirror's share counts`, "error");
        drop();
        continue;
      }
      if (!st) continue;
      await schwabOrder("DELETE", `/trader/v1/accounts/${acct.hash}/orders/${id}`);
      log.add(`Cancelled a leftover take-profit order the mirror wasn't tracking: ${what} (Schwab order ${id}, ${st})${Number(o?.filledQuantity) > 0 ? `; ${o?.filledQuantity} had filled: check the mirror's share counts` : ""}`, "warn");
    } catch (e) {
      if (/\b404\b|not found/i.test((e as Error).message)) {
        drop();
        continue;
      }
      log.add(`Couldn't check leftover take-profit order ${id}: ${(e as Error).message}`, "error");
    }
  }
}

/** Cancel a take-profit and wait for Schwab to confirm it is no longer working (fills booked). False = not confirmed. */
async function tpCancel(s: MirrorState, log: Logger, c: MirrorConfig, sym: string, why: string): Promise<boolean> {
  const t = s.tp?.[sym];
  if (!t) return true;
  if (t.dry || !t.id) {
    delete s.tp![sym];
    log.add(`DRY RUN — take-profit ${tpLabel(t)} would be cancelled: ${why}`, "trade");
    return true;
  }
  let acct: TradingAccount;
  try {
    acct = await tradingAccount();
    await schwabOrder("DELETE", `/trader/v1/accounts/${acct.hash}/orders/${t.id}`).catch(() => undefined); // already filled or gone: the reads below tell
    for (let i = 0; i < 10; i++) {
      // An OCO: its two orders too, in case cancelling the pair at Schwab didn't take them both.
      if (i === 2) for (const k of t.kids ?? []) await schwabOrder("DELETE", `/trader/v1/accounts/${acct.hash}/orders/${k}`).catch(() => undefined);
      if (await tpSync(s, log, c, acct, sym, true)) {
        log.add(`Take-profit ${tpLabel(t)} cancelled${t.filled ? ` (${t.filled} had filled)` : ""}: ${why}`, "trade");
        return true;
      }
      await sleep(150);
    }
  } catch (e) {
    log.add(`Couldn't cancel take-profit ${tpLabel(t)} (Schwab order ${t.id}): ${(e as Error).message}`, "error");
    return false;
  }
  log.add(`Take-profit ${tpLabel(t)} (Schwab order ${t.id}) not confirmed cancelled yet: holding my other ${sym} orders until it is`, "error");
  return false;
}

/** Cancel every take-profit (pause, switch off, flatten, account switch). */
async function tpCancelAll(s: MirrorState, log: Logger, c: MirrorConfig | null, why: string): Promise<void> {
  s.tpRest = {};
  if (c) await tpSweep(s, log).catch((e) => log.add(`Take-profit sweep failed: ${(e as Error).message}`, "error"));
  for (const sym of Object.keys(s.tp ?? {})) {
    const t = s.tp![sym];
    if (!c) {
      log.add(`Take-profit ${tpLabel(t)} (Schwab order ${t.id ?? "dry run"}) dropped without a check (${why}): cancel it in Schwab if it's still open`, "error");
      delete s.tp![sym];
      continue;
    }
    await tpCancel(s, log, c, sym, why);
  }
}

/**
 * Before any order of mine in a symbol with a take-profit waiting: when she has just exited at her stop, give mine
 * 1 second from her fill to fill there; then cancel it (confirmed). False = couldn't confirm: don't send the order.
 */
async function tpBeforeOrder(ctx: Ctx, sym: string, closing: boolean, herFillAt: number | null): Promise<boolean> {
  const t = ctx.s.tp?.[sym];
  if (!t) return true;
  const px = ctx.s.lastFillPrice[sym];
  if (closing && !t.dry && herFillAt && ((t.price != null && nearStop(px, t.price)) || (t.stopPx != null && nearStop(px, t.stopPx)))) {
    const wait = herFillAt + 1000 - Date.now();
    if (wait > 0) await sleep(Math.min(wait, 1000));
  }
  return tpCancel(ctx.s, ctx.log, ctx.c, sym, closing ? "the A-book is out, the rest goes at market" : "re-placed after this order");
}

/** Wait up to ~2 s for a Schwab order to fill. True = filled; false = still working, ended unfilled, or unreadable. */
async function orderFilled(acct: TradingAccount, id: string): Promise<boolean> {
  for (let i = 0; i < 10; i++) {
    try {
      const st = String((await schwabOrder<{ status?: string }>("GET", `/trader/v1/accounts/${acct.hash}/orders/${id}`)).data?.status ?? "");
      if (st === "FILLED") return true;
      if (ENDED_STATUSES.has(st)) return false;
    } catch {
      return false;
    }
    await sleep(200);
  }
  return false;
}

/** Bring the take-profits at Schwab in line with her stops: place, move, resize or cancel. */
async function tpReconcile(ctx: Ctx, positions: Positions, herOpen: HerOpenOrder[], u: Universe): Promise<void> {
  const { s, log, c, mode } = ctx;
  s.tp ??= {};
  if (mode !== "dry_run") await tpSweep(s, log).catch((e) => log.add(`Take-profit sweep failed: ${(e as Error).message}`, "error"));
  const on = tpActive(s, mode);
  const want = (): Record<string, TpWant> => (on ? tpWant(s, positions, herOpen, u) : {});
  let w = want();
  let acct: TradingAccount | null = null;
  for (const sym of [...new Set([...Object.keys(s.tp), ...Object.keys(w)])]) {
    const have = s.tp[sym];
    if (have && !have.dry && have.id) {
      try {
        acct ??= await tradingAccount();
        if (await tpSync(s, log, c, acct, sym)) w = want(); // it filled or ended: the legs may have changed
      } catch (e) {
        log.add(`Take-profit check for ${sym} failed: ${(e as Error).message}`, "error");
        continue;
      }
      if (have.leg in (s.tpRest ?? {})) {
        await tpFinish(ctx, have.leg, positions, u);
        continue;
      }
    }
    const h = s.tp[sym];
    const x = w[sym];
    if (h && x && tpSame(h, x)) continue;
    // Her bracket is ending (one side gone, her exit fill is a moment away): keep the OCO a few seconds.
    if (h && x && tpSideDropped(h, x)) {
      h.dropAt ??= Date.now();
      if (Date.now() - h.dropAt < TP_DROP_GRACE_MS) continue;
    }
    if (h) {
      if (!(await tpCancel(s, log, c, sym, x ? `now ${tpPrices(x)} for ${x.shares} of mine (${tpAt(x)})` : on ? "no resting exit of the A-book's on this position now" : pastCutoff(sessionNow(), s.ordersCutoff ?? null) ? `past the ${s.ordersCutoff} ET pending-order cutoff: none until tomorrow` : "resting exits off for now"))) continue;
      w = want();
    }
    const y = w[sym];
    if (!y) continue;
    if (mode === "dry_run") {
      s.tp[sym] = { id: null, symbol: y.symbol, leg: y.leg, side: y.side, price: y.price, stopPx: y.stopPx, shares: y.shares, filled: 0, stopId: y.stopId, targetId: y.targetId ?? null, at: Date.now(), dry: true };
      log.add(`DRY RUN — would place take-profit ${tpLabel(y)} at ${tpAt(y)} (not simulated filling)`, "trade");
      continue;
    }
    try {
      acct ??= await tradingAccount();
      // My order in this symbol just sent: Schwab rejects a resting exit for shares it doesn't hold yet
      // ("may result in an oversold/overbought position"), so wait for that order to fill first.
      const entry = ctx.sent?.[y.symbol];
      if (entry && !(await orderFilled(acct, entry))) {
        log.add(`Take-profit ${tpLabel(y)} waits: my ${y.symbol} order ${entry} hasn't filled yet (placed on the next check)`, "info");
        continue;
      }
      const r = await schwabOrder("POST", `/trader/v1/accounts/${acct.hash}/orders`, takeProfitOrder(y));
      s.tp[sym] = { id: r.orderId ?? null, symbol: y.symbol, leg: y.leg, side: y.side, price: y.price, stopPx: y.stopPx, shares: y.shares, filled: 0, stopId: y.stopId, targetId: y.targetId ?? null, at: Date.now(), dry: false };
      if (r.orderId) s.tpPlaced = [...(s.tpPlaced ?? []), r.orderId].slice(-100);
      log.add(`Take-profit placed: ${tpLabel(y)} at ${tpAt(y)} · Schwab order ${r.orderId ?? "(no id)"}`, "trade");
      if (!r.orderId) log.add("Schwab gave no order id for that take-profit: cancel it in Schwab if you switch this off", "error");
    } catch (e) {
      log.add(`Take-profit refused (${tpLabel(y)}): ${isAuthError(e) ? "Schwab login expired, reconnect in Settings" : (e as Error).message}`, "error");
      await alertSoon("mirror-tp-refused", "Take-profit NOT placed", `${tpLabel(y)} was refused: ${(e as Error).message.slice(0, 200)}`, { throttleMs: 5 * 60_000 });
    }
  }
  // Part fills booked elsewhere (e.g. while cancelling it before another order).
  for (const leg of Object.keys(s.tpRest ?? {})) await tpFinish(ctx, leg, positions, u);
}

/** For the quick check: true when the take-profits at Schwab match her stops (nothing to place, move or cancel). */
function tpInStep(s: MirrorState, mode: MirrorMode, positions: Positions, herOpen: HerOpenOrder[], u: Universe): boolean {
  const w = tpActive(s, mode) ? tpWant(s, positions, herOpen, u) : {};
  const have = s.tp ?? {};
  const keys = new Set([...Object.keys(have), ...Object.keys(w)]);
  if (Object.keys(s.tpRest ?? {}).length) return false;
  for (const k of keys) {
    const h = have[k];
    const x = w[k];
    if (!h || !x || (!tpSame(h, x) && !(tpSideDropped(h, x) && Date.now() - (h.dropAt ?? 0) < TP_DROP_GRACE_MS))) return false;
  }
  return true;
}

/** How long an OCO whose A-book bracket is ending stays as it is before it's swapped for the one side left. */
const TP_DROP_GRACE_MS = 5_000;

/** Final Schwab order statuses; any other status may still fill. */
const ENDED_STATUSES = new Set(["FILLED", "CANCELED", "REJECTED", "EXPIRED", "REPLACED"]);

/** Cancel the mirror's own orders (last 2 days) that are still open, for these symbols. Never touches others. */
async function cancelMirrorOrders(acct: TradingAccount, symbols: string[], log: Logger): Promise<void> {
  const since = Date.now() - 2 * 86_400_000;
  const ids = (await loadTrades()).filter((t) => !t.dry && t.orderId && t.at >= since && symbols.includes(t.symbol)).map((t) => t.orderId!);
  for (const id of [...new Set(ids)]) {
    try {
      const o = (await schwabOrder<{ status?: string }>("GET", `/trader/v1/accounts/${acct.hash}/orders/${id}`)).data;
      if (o?.status && !ENDED_STATUSES.has(o.status)) {
        await schwabOrder("DELETE", `/trader/v1/accounts/${acct.hash}/orders/${id}`);
        log.add(`Cancelled open mirror order ${id} (${o.status})`, "warn");
      }
    } catch (e) {
      log.add(`Couldn't check or cancel order ${id}: ${(e as Error).message}`, "error");
    }
  }
}

/**
 * Sell what the mirror holds in the authorized tickers (or, with all, every long share of them in Schwab), after
 * cancelling the mirror's open orders. Only authorized tickers are ever touched.
 */
async function flattenCore(c: MirrorConfig, s: MirrorState, log: Logger, mode: MirrorMode, all: boolean, why: string): Promise<{ sold: number; failed: number }> {
  const u = universeOf(s);
  const real = mode !== "dry_run";
  const byMirror = heldBySymbol(s, u);
  // key "SYM|long" / "SYM|short" -> shares to close
  const targets = new Map<string, number>();
  for (const [key, e] of byMirror) {
    if (u.symbols.includes(e.symbol)) targets.set(key, e.shares);
    else log.add(`${e.symbol} isn't an authorized ticker any more: not touched`, "warn");
  }
  if (real) {
    try {
      const acct = await tradingAccount();
      await cancelMirrorOrders(acct, u.symbols, log);
      if (all)
        for (const h of await heldStocks(acct, true)) {
          if (!u.symbols.includes(h.symbol) || !h.qty) continue;
          const key = `${h.symbol}|${h.qty > 0 ? "long" : "short"}`;
          targets.set(key, Math.max(targets.get(key) ?? 0, Math.abs(h.qty)));
        }
    } catch (e) {
      log.add(`Flatten: Schwab error ${(e as Error).message}`, "error");
    }
  }
  if (!targets.size) {
    log.add(`${why}: nothing to sell`, "warn");
    return { sold: 0, failed: 0 };
  }
  let sold = 0;
  let failed = 0;
  for (const [key, shares] of targets) {
    const [sym, side] = key.split("|");
    const short = side === "short";
    const intent: Intent = { leg: `${sym}*flatten`, side: short ? "BUY_TO_COVER" : "SELL", open: false, short, symbol: sym, shares, herShares: 0, herSymbol: sym, why };
    const ok = await execute({ c, sizing: sizingOf(s, c), s, log, mode }, intent, null, mode);
    if (ok) {
      sold++;
      for (const leg of byMirror.get(key)?.legs ?? []) s.legs[leg] = 0;
    } else failed++;
  }
  return { sold, failed };
}


/**
 * Follow up the mirror's own live orders: once Schwab reports one done, record what actually filled (and at what
 * price). Shares that never filled (rejected, cancelled, expired) come off the count for an opening order, or go
 * back on it for a closing one, so the check redoes them. Only the mirror's orders are looked at: shares you buy
 * or sell yourself are never fought.
 */
async function checkMirrorOrders(s: MirrorState, log: Logger): Promise<void> {
  const all = await loadTrades();
  const now = Date.now();
  const due = all.filter((t) => !t.dry && t.orderId && !t.checked && now - t.at > 15_000 && now - t.at < 2 * 86_400_000).slice(-20);
  if (!due.length) return;
  const acct = await tradingAccount();
  let changed = false;
  for (const t of due) {
    let o: { status?: string; filledQuantity?: number; orderActivityCollection?: { executionLegs?: { price?: number; quantity?: number }[] }[] } | null;
    try {
      o = (await schwabOrder<typeof o>("GET", `/trader/v1/accounts/${acct.hash}/orders/${t.orderId}`)).data;
    } catch (e) {
      if (/\b404\b|not found/i.test((e as Error).message)) {
        t.checked = true;
        changed = true;
      }
      continue;
    }
    const out = orderOutcome(o?.status, t.shares, o?.filledQuantity);
    if (!out.done) continue;
    t.checked = true;
    changed = true;
    const legs = (o?.orderActivityCollection ?? []).flatMap((a) => a.executionLegs ?? []);
    const q = legs.reduce((n, l) => n + (l.quantity ?? 0), 0);
    if (q > 0) t.price = Math.round((legs.reduce((n, l) => n + (l.price ?? 0) * (l.quantity ?? 0), 0) / q) * 100) / 100;
    if (!out.unfilled) continue;
    const instr = t.instruction ?? t.side;
    const opening = instr === "BUY" || instr === "SELL_SHORT";
    t.sent = t.shares;
    t.shares -= out.unfilled;
    if (/[+-]$/.test(t.leg)) {
      s.legs[t.leg] = Math.max(0, (s.legs[t.leg] ?? 0) + (opening ? -out.unfilled : out.unfilled));
      log.add(`Schwab ${String(o?.status).toLowerCase()} ${out.unfilled} of ${t.sent} in my ${instr.replace(/_/g, " ")} ${t.symbol} (order ${t.orderId}): the check will redo it`, "warn");
    } else {
      log.add(`Schwab ${String(o?.status).toLowerCase()} ${out.unfilled} of ${t.sent} in my ${instr.replace(/_/g, " ")} ${t.symbol} (order ${t.orderId}, ${t.why}): check Schwab`, "error");
    }
  }
  if (changed) await store().set(K.trades, JSON.stringify(all.slice(-TRADES_MAX)));
}

/** The every-poll check: trade each leg to what her current position says it should hold. */
async function reconcile(ctx: Ctx, positions: Positions, prices: Record<string, number>, u: Universe, touched: Set<string>, proportional: boolean, withSchwab: boolean): Promise<void> {
  const { s, log, mode } = ctx;
  s.legRetryAt ??= {};
  // How the mirror's own orders ended up: on the minute cron only (not the fill-triggered or frequent checks).
  if (withSchwab && mode !== "dry_run") {
    try {
      await checkMirrorOrders(s, log);
    } catch (e) {
      // Shown in the health strip; not logged every few seconds.
      s.schwabError = isAuthError(e) ? "Schwab login expired: reconnect on the Settings page" : (e as Error).message;
    }
  }
  const noOpens = pastCutoff(sessionNow(), s.cutoff) || outsideEntryWindow(sessionNow(), s.entryWindow);
  const queued = mode === "approve" ? new Set((await loadPending()).map((p) => p.intent.leg)) : new Set<string>();
  for (const leg of legKeys(u)) {
    if (touched.has(leg) || queued.has(leg) || (s.legRetryAt[leg] ?? 0) > Date.now() || leg in (s.tpHold ?? {}) || leg in (s.tpRest ?? {})) continue;
    const stayOut = leg in (s.cutoffOut ?? {});
    const her = legHer(leg);
    const held = s.legs[leg] ?? 0;
    const want = legShouldHold(leg, positions[her] ?? 0, held, s.legEntry[leg], proportional, ctx.sizing.mode === "multiplier" ? ctx.sizing.multiplier : undefined);
    if (want.bootstrap) s.legEntry[leg] = want.bootstrap;
    if (want.target === null || want.target === held) continue;
    const { symbol, short } = legTarget(leg, s.direction, u);
    const what = leg.endsWith("+") ? "long" : "short";
    const base = { leg, short, symbol, herShares: want.herSide, herSymbol: her, was: want.herSide, is: want.herSide };
    let intent: Intent;
    if (want.target === "open") {
      // In approve mode only closes are caught up (an open you rejected isn't asked again every minute).
      if (noOpens || stayOut || mode === "approve") continue;
      intent = { ...base, side: short ? "SELL_SHORT" : "BUY", open: true, shares: null, adds: 1, entry: { order: null, herLot: want.herSide, at: Date.now() }, why: `check: A-book ${what} ${her} is ${want.herSide}, you have none` };
    } else if (want.target > held) {
      if (noOpens || stayOut || mode === "approve") continue;
      intent = { ...base, side: short ? "SELL_SHORT" : "BUY", open: true, shares: null, fixedShares: want.target - held, adds: 1, why: `check: A-book ${what} ${her} is ${want.herSide}, you should hold ${want.target} (have ${held})` };
    } else {
      intent = { ...base, side: short ? "BUY_TO_COVER" : "SELL", open: false, shares: held - want.target, why: `check: A-book ${what} ${her} is ${want.herSide}, you should hold ${want.target} (have ${held})` };
    }
    const ok = await execute(ctx, intent, prices[her] ?? null, mode, null);
    if (!ok && mode !== "approve") s.legRetryAt[leg] = Date.now() + 60_000;
  }
}

/**
 * Cheap test for the frequent checks (one store read + her positions): true when her positions are what the
 * last poll saw and every leg already holds what they say it should (or is waiting out a retry).
 */
async function inStep(): Promise<boolean> {
  const s = await loadState();
  if (s.paused || !s.her) return true;
  const c = await mirrorConfig();
  if (!c.enabled) return true;
  const u = universeOf(s);
  const { positions, orders } = await herTarget(c, u.symbols);
  if (u.symbols.some((sym) => (positions[sym] ?? 0) !== (s.her?.[sym] ?? 0))) return false;
  if ((s.stopTp || s.targetStop || Object.keys(s.tp ?? {}).length || Object.keys(s.tpRest ?? {}).length) && !tpInStep(s, modeOf(s, c), positions, orders, u)) return false;
  const sizing = sizingOf(s, c);
  const proportional = sizing.mode === "shares" || sizing.mode === "fixed_dollars";
  // Buys the check wouldn't place anyway (after the cutoff, or in approve mode) don't count as out of step.
  const noBuys = pastCutoff(sessionNow(), s.cutoff) || outsideEntryWindow(sessionNow(), s.entryWindow) || modeOf(s, c) === "approve";
  return legKeys(u).every((leg) => {
    if ((s.legRetryAt?.[leg] ?? 0) > Date.now() || leg in (s.tpHold ?? {})) return true;
    const held = s.legs[leg] ?? 0;
    const w = legShouldHold(leg, positions[legHer(leg)] ?? 0, held, s.legEntry?.[leg], proportional, sizing.mode === "multiplier" ? sizing.multiplier : undefined);
    if (w.target === null || w.target === held) return true;
    return (noBuys || leg in (s.cutoffOut ?? {})) && (w.target === "open" || w.target > held);
  });
}

/** One poll: read her account, diff it, act on the changes. Called by the cron every minute. */
export async function pollMirror(source: "cron" | "stream" | "check" = "cron", hopIn: Pick<Hops, "heard" | "sent" | "tries" | "arrived" | "streamFills"> = {}): Promise<{ ok: boolean; busy?: boolean; paused?: boolean; error?: string; intents?: number }> {
  // The listener's frequent checks: only while orders can be placed, and a full poll only when something differs.
  if (source === "check") {
    if (marketSession(sessionNow()) === "closed") return { ok: true, intents: 0 };
    try {
      if (await inStep()) return { ok: true, intents: 0 };
    } catch {
      // Couldn't tell: run the full poll, which reports the error.
    }
  }
  const r = await withMirrorLock(async () => {
    const t0 = Date.now();
    const { streamFills: rawStream, ...hopTimes } = hopIn;
    const hops: Hops = { source, ...hopTimes, arrived: hopIn.arrived ?? t0, locked: t0 };
    const log = new Logger();
    const s = await loadState();
    s.lastPollAt = Date.now();
    if (s.migrationNote) {
      log.add(s.migrationNote, s.paused ? "error" : "warn");
      delete s.migrationNote;
    }
    const status = (text: string, level: LogLine["level"]) => {
      if (s.lastStatus !== text) log.add(text, level);
      s.lastStatus = text;
    };
    let c: MirrorConfig;
    try {
      c = await mirrorConfig();
    } catch (e) {
      status(`Not running: ${(e as Error).message}`, "error");
      await saveState(s);
      await log.flush();
      return { ok: false, error: (e as Error).message };
    }
    if ((!c.enabled || s.paused) && Object.keys(s.tp ?? {}).length) await tpCancelAll(s, log, c, s.paused ? "mirror paused" : "MIRROR_ENABLED is false");
    if (!c.enabled) {
      status("MIRROR_ENABLED is false: watching nothing, placing nothing", "warn");
      await saveState(s);
      await log.flush();
      return { ok: true, intents: 0 };
    }
    if (s.paused) {
      status("Paused: not watching A-book account, placing nothing", "warn");
      await saveState(s);
      await log.flush();
      return { ok: true, paused: true, intents: 0 };
    }
    const mode = modeOf(s, c);
    try {
      // Pending approvals older than 5 minutes lapse.
      const pending = await loadPending();
      const live = pending.filter((p) => p.expiresAt > Date.now());
      for (const p of pending.filter((x) => x.expiresAt <= Date.now())) log.add(`Approval expired: ${p.intent.side} ${p.intent.symbol} (leg ${p.intent.leg})`, "warn");
      if (live.length !== pending.length) await savePending(live);

      const u = universeOf(s);
      // Both reads at once: every millisecond here is time behind her fill.
      // Her orders count in full from their first fill (herTarget): one trade of mine per order of hers.
      // eslint-disable-next-line prefer-const
      let [{ positions, prices, filling, orders: herOpen }, fills] = await Promise.all([herTarget(c, u.symbols), herFills(c, s.cursor, u.symbols)]);
      hops.herRead = Date.now();
      const seen = new Set(s.seenFills);
      const newFills: HerFill[] = [];
      for (const f of fills) {
        if (seen.has(f.id)) continue;
        seen.add(f.id);
        newFills.push({ id: f.id, orderId: f.order_id ?? null, symbol: f.symbol, side: f.side, qty: Number(f.qty) || 0, at: Date.parse(f.transaction_time) || 0 });
        const px = Number(f.price);
        if (Number.isFinite(px)) s.lastFillPrice[f.symbol] = px;
        const at = Date.parse(f.transaction_time);
        if (Number.isFinite(at)) s.lastFillAt[f.symbol] = at;
        log.add(`A-book fill: ${f.side.toUpperCase()} ${f.qty} ${f.symbol} @ ${f.price}`);
        if (!s.cursor || f.transaction_time > s.cursor) s.cursor = f.transaction_time;
      }
      s.seenFills = [...seen].slice(-300);
      // Her fills the listener heard on Alpaca's stream: Alpaca's fill list can lag them by a second or two. They
      // only count as proof of a sale (the reduction guard below) and give her fill price and time; positions,
      // sizes and entries still come from Alpaca's reads above.
      const streamFills = parseStreamFills(rawStream, u.symbols, Date.now());
      for (const f of streamFills) {
        if (!((s.lastFillAt[f.symbol] ?? 0) >= f.at)) {
          s.lastFillAt[f.symbol] = f.at;
          s.lastFillPrice[f.symbol] = f.price;
        }
      }
      // One time (asked for on Dec 16): leave that day's last trade out of the stats on both sides. Mine: the
      // 3:34 PM buy and the 4:01 PM cutoff sale. The A-book's: its 3:34 PM short entry, still open.
      if (!s.statsSeed1216) {
        s.statsSeed1216 = true;
        try {
          const day = await herFills(c, "2026-12-16T05:00:00Z", ["TQQQ"]);
          const f = day.find((x) => x.symbol === "TQQQ" && x.side.toLowerCase().startsWith("sell") && Number(x.price) === 45.79 && x.transaction_time.startsWith("2026-12-16T20:34"));
          let skip = skipOf(s);
          skip = { ...skip, mine: [...new Set([...skip.mine, "1009035515601", "1009036392796"])] };
          if (f && !skip.her[f.id]) {
            skip = toggleHerSkip(skip, { id: f.id, symbol: f.symbol, side: f.side, qty: Number(f.qty) || 0 }, true);
            const pos = positions.TQQQ ?? 0;
            const carry = skip.herCarry.TQQQ ?? 0;
            skip.herCarry.TQQQ = Math.sign(carry) === Math.sign(pos) ? Math.sign(carry) * Math.min(Math.abs(carry), Math.abs(pos)) : 0;
          }
          s.statsSkip = skip;
          log.add(`Left out of the stats: my 3:34 PM buy and 4:01 PM sale of 100 TQQQ${f ? ", and the A-book's 3:34 PM short entry (its close will be left out too)" : " (the A-book's 3:34 PM entry wasn't found: use its \"leave out\" link)"}`, "warn");
        } catch (e) {
          s.statsSeed1216 = false;
          log.add(`Couldn't leave the Dec 16 trade out of the stats yet: ${(e as Error).message}`, "error");
        }
      }
      // Stats only: fills closing an A-book position left out of the stats are left out too.
      if (newFills.length && Object.values(s.statsSkip?.herCarry ?? {}).some(Boolean)) {
        const r = absorbHerFills(skipOf(s), newFills);
        if (r.absorbed.length) {
          s.statsSkip = r.skip;
          for (const x of r.absorbed) log.add(`A-book fill of ${x.qty} ${x.symbol} closes a position left out of the stats: not counted in them`);
        }
      }
      if (filling.length && newFills.length) log.add(`A-book order still filling (${filling.join(", ")}): following the whole order now`);
      // Her entry sizes from her fills (countEntry). An entry recorded before this was counted gets its fills
      // from today's history once.
      s.legEntry ??= {};
      const fixLots = async (pass: HerFill[]) => {
        let today: HerFill[] | null = null;
        for (const leg of Object.keys(s.legEntry)) {
          const e = s.legEntry[leg];
          if (!e || !((s.legs[leg] ?? 0) > 0)) continue;
          const sym = legHer(leg);
          const long = leg.endsWith("+");
          let src = pass;
          let base = e;
          if (e.lot === undefined) {
            today ??= (await herFills(c, new Date(etBounds().dayStart).toISOString(), u.symbols)).map((f) => ({ id: f.id, orderId: f.order_id ?? null, symbol: f.symbol, side: f.side, qty: Number(f.qty) || 0, at: Date.parse(f.transaction_time) || 0 }));
            src = today;
            const st = entryStart(today, sym, long, positions[sym] ?? 0);
            if (st !== null && (e.at === undefined || !(e.orders ?? []).length)) base = { ...e, at: st };
          }
          const n = countEntry(base, src, sym, long, herOpen, positions[sym] ?? 0);
          if (n.herLot !== e.herLot) log.add(`A-book ${long ? "long" : "short"} ${sym} entry counted from A-book fills: ${e.herLot} → ${n.herLot} shares (your ${e.mine} stand for that)`, "warn");
          s.legEntry[leg] = n;
        }
      };
      await fixLots(newFills);

      // A smaller position of hers counts only with a sale of hers behind it: a read that lands mid-update must not
      // make the mirror sell and then buy back.
      const nowMs = Date.now();
      s.herRecent = [...(s.herRecent ?? []), ...newFills.map((f) => ({ symbol: f.symbol, side: f.side.toLowerCase(), at: f.at || nowMs })), ...streamFills.map((f) => ({ symbol: f.symbol, side: f.side, at: f.at }))].filter((f) => nowMs - f.at < 180_000).slice(-200);
      const g = guardReductions(
        s.her,
        positions,
        u.symbols,
        (sym, side) => (s.herRecent ?? []).some((f) => f.symbol === sym && f.side === side) || herOpen.some((o) => o.symbol === sym && o.side.toLowerCase() === side && o.filled > 0),
        s.herHeldSince ?? {},
        nowMs,
      );
      const newlyHeld = Object.keys(g.since).some((k) => !(s.herHeldSince ?? {})[k]);
      s.herHeldSince = g.since;
      if (newlyHeld) log.add(`A-book position read smaller with no sale of the A-book's behind it (${g.held.join(", ")}): waiting for A-book fills before trading`);
      positions = g.accepted;
      // Her lot can't be more than the most she has held on that side since the entry (see lotOf).
      for (const [leg, e] of Object.entries(s.legEntry ?? {})) {
        if (!e) continue;
        const p = positions[legHer(leg)] ?? 0;
        const side = Math.max(0, leg.endsWith("+") ? p : -p);
        e.peak = Math.max(e.peak ?? 0, side);
      }
      // A leg a take-profit closed while she stayed in opens again only once her position changes.
      for (const [leg, was] of Object.entries(s.tpHold ?? {})) if ((positions[legHer(leg)] ?? 0) !== was) delete s.tpHold![leg];
      const d = diffPositions(s.her, positions, s.legs, s.direction, u);
      if (d.baselined.length) log.add(`Baseline recorded (no trade): ${d.baselined.map((x) => `${x} ${positions[x] ?? 0}`).join(", ")}`);
      for (const n of d.notes) log.add(n);
      if (d.intents.length && source === "stream") log.add("Triggered at once by A-book fill (Railway listener)");
      const sizing = sizingOf(s, c);
      // "N shares" / "$ per add": keep each leg in proportion to her side (see proportionalStep).
      const proportional = sizing.mode === "shares" || sizing.mode === "fixed_dollars";
      s.legEntry ??= {};
      let intents: Intent[] = [];
      const ratio = sizing.mode === "multiplier" ? sizing.multiplier : undefined;
      for (const i of d.intents) {
        // "Her shares × N": trade to the target, never add per fill.
        if (ratio !== undefined) {
          const held = s.legs[i.leg] ?? 0;
          const target = multTarget(i.is ?? 0, ratio);
          const delta = target - held;
          if (delta > 0) intents.push({ ...i, open: true, side: i.short ? "SELL_SHORT" : "BUY", shares: null, fixedShares: delta, adds: 1, why: `${i.why} → you ${target}` });
          else if (delta < 0) intents.push({ ...i, open: false, side: i.short ? "BUY_TO_COVER" : "SELL", shares: -delta, why: `${i.why} → you ${target}` });
          else log.add(`${i.why}: your ${i.symbol} stays at ${held} (the A-book × ${ratio})`);
          continue;
        }
        if (!proportional) {
          if (i.open || (i.shares ?? 0) > 0) intents.push(i);
          continue;
        }
        const held = s.legs[i.leg] ?? 0;
        const was = i.was ?? 0;
        const is = i.is ?? 0;
        // A leg opened before proportional sizing: take its current size against her side as the entry.
        if (!s.legEntry[i.leg] && held > 0 && was > 0) s.legEntry[i.leg] = { order: null, herLot: was, mine: held };
        const long = i.leg.endsWith("+");
        const orders = herOrdersIn(newFills, i.herSymbol, long);
        const step = proportionalStep(was, is, held, s.legEntry[i.leg], orders);
        const buySide = i.short ? "SELL_SHORT" : "BUY";
        const sellSide = i.short ? "BUY_TO_COVER" : "SELL";
        if (step.kind === "open") {
          intents.push({ ...i, open: true, side: buySide, shares: null, adds: 1, entry: { order: orders[0]?.id ?? null, herLot: is, at: orders.length ? Math.min(...orders.map((o) => o.at)) : Date.now(), orders: orders.map((o) => o.id) } });
        } else if (step.kind === "grow") {
          s.legEntry[i.leg] = { ...s.legEntry[i.leg], herLot: step.herLot, orders: step.orders };
          log.add(`Still A-book entry (same order, or another within ${ENTRY_MERGE_MS / 1000}s of it) (${i.why}): your ${i.symbol} stays at ${held}`);
        } else if (step.delta > 0) {
          intents.push({ ...i, open: true, side: buySide, shares: null, fixedShares: step.delta, adds: 1, why: `${i.why} → you ${step.target}` });
        } else if (step.delta < 0) {
          intents.push({ ...i, open: false, side: sellSide, shares: -step.delta, why: `${i.why} → you ${step.target}` });
        } else log.add(`${i.why}: your ${i.symbol} stays at ${held} (in proportion)`);
      }
      // Stay out: a position the cutoff closed isn't re-entered (not the next morning either) while the A-book
      // still holds it; once the A-book is flat there, its next entry is followed as usual.
      if (s.cutoffOut === undefined) {
        // First run with this rule: a cutoff that already closed a position the A-book still holds.
        s.cutoffOut = {};
        if (s.cutoffDoneOn) for (const leg of legKeys(u)) if (herSideOf(leg, positions) > 0 && !(s.legs[leg] ?? 0)) s.cutoffOut[leg] = true;
      }
      for (const leg of Object.keys(s.cutoffOut)) {
        if (herSideOf(leg, positions) > 0) continue;
        delete s.cutoffOut[leg];
        log.add(`The A-book closed its ${leg.endsWith("+") ? "long" : "short"} ${legHer(leg)} (the one the cutoff took you out of): its next entry is followed again`);
      }
      // Daily cutoff: once past it, close the mirror's positions (once a day) and open nothing new until tomorrow.
      if (pastCutoff(sessionNow(), s.cutoff)) {
        if (s.cutoffDoneOn !== today() && marketSession(sessionNow()) !== "closed") {
          s.cutoffDoneOn = today();
          const heldBefore = legKeys(u).filter((leg) => (s.legs[leg] ?? 0) > 0);
          const f = await flattenCore(c, s, log, mode === "dry_run" ? "dry_run" : "auto", false, `Daily cutoff ${s.cutoff} ET: closing the mirror's positions`);
          log.add(`Daily cutoff ${s.cutoff} ET: ${f.sold} symbol(s) closed${f.failed ? `, ${f.failed} failed (check Schwab)` : ""}; no new positions until tomorrow`, f.failed ? "error" : "warn");
          for (const leg of heldBefore) {
            if ((s.legs[leg] ?? 0) || !(herSideOf(leg, positions) > 0)) continue;
            s.cutoffOut[leg] = true;
            // Known at once: the phone alert doesn't wait out the usual minute.
            (s.mismatch ??= {})[leg] = { since: 0 };
          }
        }
        for (const i of intents.filter((x) => x.open)) log.add(`After the ${s.cutoff} ET cutoff: not opening ${i.symbol} (${i.why})`, "warn");
        intents = intents.filter((x) => !x.open);
      }
      {
        const out = intents.filter((x) => x.open && x.leg in (s.cutoffOut ?? {}));
        for (const i of out) log.add(`Staying out of ${i.symbol}: the cutoff closed this position and the A-book still holds it (${i.why})`, "warn");
        if (out.length) intents = intents.filter((x) => !out.includes(x));
      }
      // Entry window: outside it, no new positions or adds; closes still follow her.
      if (outsideEntryWindow(sessionNow(), s.entryWindow)) {
        for (const i of intents.filter((x) => x.open)) log.add(`Outside the entry window ${s.entryWindow!.from}–${s.entryWindow!.to} ET: not opening ${i.symbol} (${i.why})`, "warn");
        intents = intents.filter((x) => !x.open);
      }
      const ctx: Ctx = { c, sizing, s, log, mode, hops };
      // Multiplier / match: one add per order of hers; later pieces of an order already followed add nothing.
      for (const i of intents.filter((x) => x.open && !proportional && !x.fixedShares)) {
        const a = addsFor(newFills, i.herSymbol, i.leg.endsWith("+"), s.herOrders ?? {}, ctx.sizing.multiplier, herOpen);
        s.herOrders = a.tracks;
        i.adds = a.adds;
        i.multShares = a.known ? a.multShares : null;
      }
      const ids = Object.keys(s.herOrders ?? {});
      if (ids.length > 200) for (const id of ids.slice(0, ids.length - 200)) delete s.herOrders[id];
      const touched = new Set<string>(d.intents.map((i) => i.leg));
      for (const i of intents) {
        if (i.open && !proportional && i.adds === 0 && ctx.sizing.mode !== "multiplier" && ctx.sizing.mode !== "match") {
          log.add(`Another fill of A-book order already mirrored: no new ${i.symbol} (${i.why})`);
          continue;
        }
        if (i.open && ctx.sizing.mode === "multiplier" && i.multShares === 0) {
          log.add(`Already sized for A-book whole order × ${ctx.sizing.multiplier} (or it doesn't reach the next whole share yet): no new ${i.symbol} (${i.why})`);
          continue;
        }
        // Her latest fill counts as the trigger only if it is recent (her position can also change without one).
        const fillAt = s.lastFillAt[i.herSymbol] ?? null;
        const recent = fillAt !== null && Date.now() - fillAt < 15 * 60_000;
        const fillPx = s.lastFillPrice[i.herSymbol];
        await execute(ctx, i, fillPx ?? prices[i.herSymbol] ?? null, mode, recent ? fillAt : null);
      }
      if (intents.length) log.add(`Order${intents.length > 1 ? "s" : ""} sent ${Date.now() - t0} ms into this ${source === "stream" ? "fill-triggered " : ""}check`);
      // Every poll: check each leg against what her position says it should hold, and make up any difference
      // (a skipped or failed order, an order that never filled), so nothing stays skipped.
      // How my earlier orders ended up (a GET per order) only on the minute cron: a fill-triggered check frees the
      // lock for her next fill as soon as its own order is out.
      await fixLots(newFills);
      if (marketSession(sessionNow()) !== "closed") await reconcile(ctx, positions, prices, u, touched, proportional, source === "cron");
      if (s.stopTp || s.targetStop || Object.keys(s.tp ?? {}).length || Object.keys(s.tpRest ?? {}).length) await tpReconcile(ctx, positions, herOpen, u);
      // Phone alert when a leg has been out of line with the A-book for a minute (and again when it is back).
      s.mismatch ??= {};
      for (const leg of legKeys(u)) {
        const held = s.legs[leg] ?? 0;
        const w = legShouldHold(leg, positions[legHer(leg)] ?? 0, held, s.legEntry[leg], proportional, ctx.sizing.mode === "multiplier" ? ctx.sizing.multiplier : undefined);
        const sym = legTarget(leg, s.direction, u).symbol;
        const what = `${leg.endsWith("+") ? "long" : "short"} ${w.herSide} ${legHer(leg)}`;
        const m = s.mismatch[leg];
        if (w.target === null || w.target === held) {
          if (m?.alerted) {
            log.add(`Back in line with the A-book in ${sym}`);
            if (mode !== "dry_run") await alertSoon(`mirror-inline-${leg}`, "Mirror back in line", `${sym}: you hold ${held}, as the A-book's position says you should.`, { throttleMs: 60_000 });
          }
          delete s.mismatch[leg];
          continue;
        }
        const cur = (s.mismatch[leg] = m ?? { since: Date.now() });
        if (cur.alerted || Date.now() - cur.since < 60_000) continue;
        cur.alerted = true;
        const why =
          leg in (s.cutoffOut ?? {})
            ? "the cutoff closed your position; staying out until the A-book closes this one"
            : leg in (s.tpHold ?? {}) || leg in (s.tpRest ?? {})
              ? "your resting exit filled and the A-book's hasn't"
              : mode === "approve"
                ? "waiting for your approval"
                : w.target !== "open" && w.target < held
                  ? "the mirror keeps trying to close; check Schwab"
                  : pastCutoff(sessionNow(), s.cutoff)
                    ? "past today's cutoff, nothing new is opened"
                    : outsideEntryWindow(sessionNow(), s.entryWindow)
                      ? "outside the entry window"
                      : "the mirror keeps trying; check Schwab";
        const text = `A-book is ${w.herSide ? what : `flat ${legHer(leg)}`}; you hold ${held} ${sym}${typeof w.target === "number" ? ` (should be ${w.target})` : ""}: ${why}.`;
        log.add(`Out of line with the A-book: ${text}`, "warn");
        if (mode !== "dry_run") await alertSoon(`mirror-mismatch-${leg}`, "Mirror out of line with A-book", text, { throttleMs: 60_000, high: true });
      }
      s.her = { ...positions };
      for (const k of Object.keys(s.her)) if (!u.symbols.includes(k)) delete s.her[k];
      status(`Running: ${s.direction} A-book trades (${mode.replace("_", " ")})`, "info");
      // At most one P/L point a minute from the frequent checks and fill-triggered ones.
      await samplePnl(source !== "cron").catch((e) => log.add(`P/L sample skipped: ${(e as Error).message}`, "warn"));
      return { ok: true, intents: d.intents.length };
    } catch (e) {
      status(`Poll failed: ${(e as Error).message}`, "error");
      return { ok: false, error: (e as Error).message };
    } finally {
      await saveState(s);
      await log.flush();
    }
  });
  return "busy" in r ? { ok: false, busy: true } : r;
}

// ---- Dashboard actions ----

// ---- Health: the Railway listener reports in every minute; the dashboard flags anything that goes quiet. ----

export interface ListenerBeat {
  at: number;
  stream: string;
  since: number | null;
}
const STREAM_STATES = ["connecting", "connected", "disconnected", "unauthorized", "paused"];

export async function listenerHeartbeat(stream: string | null, since: number): Promise<void> {
  const beat: ListenerBeat = { at: Date.now(), stream: stream && STREAM_STATES.includes(stream) ? stream : "unknown", since: Number.isFinite(since) && since > 0 ? since : null };
  await store().set("mirror:listener", JSON.stringify(beat));
}

async function loadBeat(): Promise<ListenerBeat | null> {
  const b = await store().get<ListenerBeat | string>("mirror:listener");
  return typeof b === "string" ? (JSON.parse(b) as ListenerBeat) : b;
}

export interface Health {
  level: "ok" | "warn" | "down";
  text: string;
}

/** For the Railway listener: paused (dashboard or MIRROR_ENABLED=false) and the authorized tickers. */
export async function mirrorStatus(): Promise<{ paused: boolean; symbols: string[]; keys: string }> {
  const s = await loadState();
  const off = (process.env.MIRROR_ENABLED ?? "").trim().toLowerCase() === "false";
  // Changes whenever the copied account is switched, replaced or removed, so the listener fetches its keys and reconnects.
  return { paused: off || s.paused, symbols: universeOf(s).symbols, keys: await herCredsVersion() };
}

/** For the Railway listener only (CRON_SECRET): her keys saved on the dashboard and the stream they belong to; null = use its env vars. */
export async function listenerCreds(): Promise<{ keyId: string; secret: string; stream: string } | null> {
  const k = await loadHerCreds();
  return k ? { keyId: k.keyId, secret: k.secret, stream: streamUrlFor(k.live) } : null;
}

const slotName = (slot: Slot) => (slot === "live" ? "LIVE" : "paper");
const busyErr = { ok: false, error: "Busy with a poll, try again in a few seconds" };

/**
 * Save the keys of one of her Alpaca accounts (paper or live), tested against Alpaca first. When that is the
 * account being copied (or the first one saved), the copied account changes: a new set of positions and fills,
 * so the mirror pauses and forgets what it knew about her; resuming takes her positions then as the baseline.
 * Saving the other account's keys changes nothing until you switch to it. My Schwab positions and the mirror's
 * leg counts are left as they are.
 */
export async function setHerAlpacaKeys(raw: { keyId?: unknown; secret?: unknown; live?: unknown } | null): Promise<{ ok: boolean; error?: string; account?: string; switched?: boolean }> {
  const keyId = String(raw?.keyId ?? "").trim();
  const secret = String(raw?.secret ?? "").trim();
  const slot: Slot = raw?.live === true ? "live" : "paper";
  if (!/^[A-Za-z0-9]{8,64}$/.test(keyId)) return { ok: false, error: "That key ID doesn't look right (letters and digits, like PK… or AK…)" };
  if (!/^[A-Za-z0-9/+=_-]{16,128}$/.test(secret)) return { ok: false, error: "That secret doesn't look right" };
  const t = await testAlpacaKeys(keyId, secret, slot === "live");
  if (!t.ok) return { ok: false, error: t.error };
  const r = await withMirrorLock(async () => {
    const s = await loadState();
    const log = new Logger();
    const v0 = await herCredsView();
    if (v0.active === slot || !v0.active) await tpCancelAll(s, log, await mirrorConfig().catch(() => null), "A-book account is changing");
    const changed = await saveHerCreds(slot, keyId, secret, t.account);
    const what = `A-book ${slotName(slot)} account …${t.account}${t.status && t.status !== "ACTIVE" ? ` (status ${t.status})` : ""}, key …${keyId.slice(-4)}`;
    if (changed) {
      forgetHer(s);
      await savePending([]);
      log.add(`Keys saved for ${what}, now the account copied. Mirror paused: resume when ready; A-book positions then are the baseline`, "warn");
    } else log.add(`Keys saved for ${what} (not copied: switch to it under A-book Alpaca accounts)`, "info");
    await saveState(s);
    await log.flush();
    return { ok: true, account: t.account, switched: changed };
  });
  return "busy" in r ? busyErr : r;
}

/** Copy her other saved account (paper ↔ live). The mirror pauses, like any change of the copied account. */
export async function switchHerAlpaca(raw: unknown): Promise<{ ok: boolean; error?: string }> {
  const slot: Slot = raw === "live" ? "live" : "paper";
  const r = await withMirrorLock(async () => {
    const v = await herCredsView();
    if (v.active === slot) return { ok: true };
    const s = await loadState();
    const log = new Logger();
    if (!v.slots[slot]) return { ok: false, error: `No keys saved for A-book ${slotName(slot)} account yet` };
    await tpCancelAll(s, log, await mirrorConfig().catch(() => null), "A-book account is changing");
    if (!(await switchHerCreds(slot))) return { ok: false, error: `No keys saved for A-book ${slotName(slot)} account yet` };
    forgetHer(s);
    await savePending([]);
    const k = v.slots[slot];
    log.add(`Now copying A-book ${slotName(slot)} account${k?.account ? ` …${k.account}` : ""}. Mirror paused: resume when ready; A-book positions then are the baseline`, "warn");
    await saveState(s);
    await log.flush();
    return { ok: true };
  });
  return "busy" in r ? busyErr : r;
}

/** Remove one account's keys. If it was the copied one, the mirror pauses and copies the other saved account (or the env vars). */
export async function clearHerAlpacaKeys(raw: unknown): Promise<{ ok: boolean; error?: string }> {
  const slot: Slot = raw === "live" ? "live" : "paper";
  const r = await withMirrorLock(async () => {
    const s = await loadState();
    const log = new Logger();
    if ((await herCredsView()).active === slot) await tpCancelAll(s, log, await mirrorConfig().catch(() => null), "A-book account is changing");
    const changed = await clearHerCreds(slot);
    if (changed) {
      forgetHer(s);
      await savePending([]);
      const v = await herCredsView();
      log.add(`A-book ${slotName(slot)} keys removed. Now copying ${v.source === "dashboard" ? `A-book ${v.live ? "LIVE" : "paper"} account` : v.source === "env" ? "the env-var account" : "nothing (no keys)"}. Mirror paused`, "warn");
    } else log.add(`A-book ${slotName(slot)} keys removed (not the copied account)`, "info");
    await saveState(s);
    await log.flush();
    return { ok: true };
  });
  return "busy" in r ? busyErr : r;
}

/** Pause and drop everything learned from her old account; fills before now are never read. */
function forgetHer(s: MirrorState) {
  s.paused = true;
  s.her = null;
  s.cursor = new Date().toISOString();
  s.seenFills = [];
  s.herOrders = {};
  s.legEntry = {};
  s.herRecent = [];
  s.herHeldSince = {};
  s.lastStatus = null;
}

/**
 * Kill switch: pause first (nothing new is watched or placed, the listener disconnects, approvals are dropped),
 * then cancel the mirror's open orders and sell its shares in the authorized tickers, or every long share of
 * them with `all`. In dry run it is simulated like any other mirror trade.
 */
export async function flattenAll(all: boolean): Promise<{ ok: boolean; error?: string; sold?: number; failed?: number }> {
  const r = await withMirrorLock(async () => {
    const log = new Logger();
    const s = await loadState();
    try {
      const c = await mirrorConfig();
      s.paused = true;
      s.lastStatus = null;
      await savePending([]);
      await tpCancelAll(s, log, c, "flatten");
      await saveState(s);
      log.add(`FLATTEN by you: paused, then closing ${all ? "every position in the authorized tickers" : "the mirror's positions"} (${universeOf(s).entries.join(", ")})`, "warn");
      const mode = modeOf(s, c) === "dry_run" ? "dry_run" : "auto";
      if (marketSession(sessionNow()) === "closed") {
        log.add("Market closed: nothing could be sold now. The mirror stays paused; flatten again when the market opens (7:00 am ET pre-market).", "error");
        return { ok: false, error: "Market closed: paused, but nothing sold. Flatten again from 7:00 am ET." };
      }
      const f = await flattenCore(c, s, log, mode, all, "Flatten");
      log.add(`Flatten done: ${f.sold} symbol(s) closed${f.failed ? `, ${f.failed} failed: check Schwab now` : ""}. Still paused.`, f.failed ? "error" : "warn");
      return { ok: f.failed === 0, sold: f.sold, failed: f.failed, error: f.failed ? `${f.failed} sell(s) failed: check Schwab` : undefined };
    } catch (e) {
      log.add(`Flatten failed: ${(e as Error).message}`, "error");
      return { ok: false, error: (e as Error).message };
    } finally {
      await saveState(s);
      await log.flush();
    }
  });
  return "busy" in r ? { ok: false, error: "Busy with a poll: try again in a few seconds" } : r;
}

/** Edit the authorized tickers. A ticker the mirror still holds shares for can't be removed or re-paired. */
export async function setTickers(raw: unknown): Promise<{ ok: boolean; error?: string }> {
  if (!Array.isArray(raw)) return { ok: false, error: "Send a list of tickers" };
  let next: Universe;
  try {
    next = parseUniverse(raw.map(String));
  } catch (e) {
    return { ok: false, error: (e as Error).message };
  }
  if (!next.symbols.length) return { ok: false, error: "Keep at least one ticker (use Pause to stop everything)" };
  const r = await withMirrorLock(async () => {
    const s = await loadState();
    const old = universeOf(s);
    for (const [leg, n] of Object.entries(s.legs)) {
      if (!(n > 0)) continue;
      const before = legTarget(leg, s.direction, old);
      const after = next.symbols.includes(legHer(leg)) ? legTarget(leg, s.direction, next) : null;
      if (!after || before.symbol !== after.symbol || before.short !== after.short)
        return { ok: false, error: `The mirror still holds ${n} ${before.symbol}${before.short ? " short" : ""} for ${leg}: flatten it or correct the count to 0 first` };
    }
    s.tickers = next.entries;
    if (s.her) for (const k of Object.keys(s.her)) if (!next.symbols.includes(k)) delete s.her[k];
    s.lastFillPrice = Object.fromEntries(Object.entries(s.lastFillPrice).filter(([k]) => next.symbols.includes(k)));
    await saveState(s);
    const log = new Logger();
    const added = next.symbols.filter((x) => !old.symbols.includes(x));
    const removed = old.symbols.filter((x) => !next.symbols.includes(x));
    log.add(`Tickers: ${next.entries.join(", ")}${added.length ? ` (added ${added.join(", ")}: A-book current position is the baseline)` : ""}${removed.length ? ` (removed ${removed.join(", ")})` : ""}`, "warn");
    await log.flush();
    return { ok: true };
  });
  return "busy" in r ? { ok: false, error: "Busy with a poll, try again in a few seconds" } : r;
}

/** Entry window {from, to} ("HH:MM" ET, 24h) or null for any time. */
export async function setEntryWindow(raw: { from?: unknown; to?: unknown } | null): Promise<{ ok: boolean; error?: string }> {
  let w: EntryWindow | null = null;
  if (raw && (raw.from || raw.to)) {
    const f = parseHHMM(String(raw.from ?? ""));
    const t = parseHHMM(String(raw.to ?? ""));
    if (f === null || t === null) return { ok: false, error: "Use times like 09:30 and 11:00" };
    if (t <= f) return { ok: false, error: "The end must be after the start" };
    const hm = (m: number) => `${String(Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`;
    w = { from: hm(f), to: hm(t) };
  }
  const r = await withMirrorLock(async () => {
    const s = await loadState();
    s.entryWindow = w;
    await saveState(s);
    const log = new Logger();
    log.add(w ? `Entry window set: open and add only ${w.from}–${w.to} ET (closes always follow the A-book)` : "Entry window removed: open any time", "warn");
    await log.flush();
    return { ok: true };
  });
  return "busy" in r ? { ok: false, error: "Busy with a poll, try again in a few seconds" } : r;
}

/** Leave one of today's trades out of the stats, or put it back. who "mine": a Schwab order id; "her": an A-book fill id. */
export async function setStatsSkip(raw: { who?: unknown; id?: unknown; on?: unknown }): Promise<{ ok: boolean; error?: string }> {
  const who = raw.who === "mine" || raw.who === "her" ? raw.who : null;
  const id = typeof raw.id === "string" && raw.id.length <= 80 ? raw.id : null;
  if (!who || !id) return { ok: false, error: "Which trade?" };
  const on = raw.on !== false;
  let fill: { id: string; symbol: string; side: string; qty: number } | null = null;
  let herNow: Positions = {};
  if (who === "her") {
    const c = await mirrorConfig();
    const st = await loadState();
    const f = (await herFills(c, new Date(etBounds().dayStart).toISOString(), universeOf(st).symbols)).find((x) => x.id === id);
    if (!f) return { ok: false, error: "That A-book fill isn't one of today's" };
    fill = { id: f.id, symbol: f.symbol, side: f.side, qty: Number(f.qty) || 0 };
    herNow = (await herPositions(c, universeOf(st).symbols)).positions;
  }
  const r = await withMirrorLock(async () => {
    const s = await loadState();
    const skip = skipOf(s);
    if (fill) {
      const next = toggleHerSkip(skip, fill, on);
      // A left-out open position can't be more than (or the other side of) what the A-book holds now.
      const pos = herNow[fill.symbol] ?? 0;
      const c = next.herCarry[fill.symbol] ?? 0;
      next.herCarry[fill.symbol] = Math.sign(c) === Math.sign(pos) ? Math.sign(c) * Math.min(Math.abs(c), Math.abs(pos)) : 0;
      s.statsSkip = next;
    }
    else s.statsSkip = { ...skip, mine: on ? [...new Set([...skip.mine, id])].slice(-200) : skip.mine.filter((x) => x !== id) };
    await saveState(s);
    const log = new Logger();
    log.add(`${who === "mine" ? `My Schwab order ${id}` : `A-book fill ${fill!.side} ${fill!.qty} ${fill!.symbol}`} ${on ? "left out of" : "counted again in"} the stats`, "warn");
    await log.flush();
    return { ok: true };
  });
  return "busy" in r ? { ok: false, error: "Busy with a poll, try again in a few seconds" } : r;
}

/** Daily time "HH:MM" (ET, 24h) to cancel the mirror's resting exit orders, or null for none. */
export async function setOrdersCutoff(raw: unknown): Promise<{ ok: boolean; error?: string }> {
  const v = raw === null || raw === "" ? null : String(raw).trim();
  const min = v === null ? null : parseHHMM(v);
  if (v !== null && min === null) return { ok: false, error: "Use a time like 15:59" };
  const norm = min === null ? null : `${String(Math.floor(min / 60)).padStart(2, "0")}:${String(min % 60).padStart(2, "0")}`;
  const r = await withMirrorLock(async () => {
    const s = await loadState();
    s.ordersCutoff = norm;
    if (norm) s.ordersCutoffLast = norm;
    await saveState(s);
    const log = new Logger();
    log.add(norm ? `Pending-order cutoff set: ${norm} ET (cancel the mirror's resting exit orders, place none until the next day)` : "Pending-order cutoff off", "warn");
    await log.flush();
    return { ok: true };
  });
  return "busy" in r ? { ok: false, error: "Busy with a poll, try again in a few seconds" } : r;
}

/** Daily cutoff "HH:MM" (ET, 24h) or null for none. */
export async function setCutoff(raw: unknown): Promise<{ ok: boolean; error?: string }> {
  const v = raw === null || raw === "" ? null : String(raw).trim();
  if (v !== null && parseHHMM(v) === null) return { ok: false, error: "Use a time like 15:45" };
  const norm = v === null ? null : `${String(Math.floor(parseHHMM(v)! / 60)).padStart(2, "0")}:${String(parseHHMM(v)! % 60).padStart(2, "0")}`;
  const r = await withMirrorLock(async () => {
    const s = await loadState();
    s.cutoff = norm;
    if (norm) s.cutoffLast = norm;
    // A new cutoff later today runs today even if an earlier one already did.
    if (norm && !pastCutoff(sessionNow(), norm)) s.cutoffDoneOn = null;
    await saveState(s);
    const log = new Logger();
    log.add(norm ? `Daily cutoff set: ${norm} ET (close the mirror's positions, open nothing new until the next day)` : "Daily cutoff removed", "warn");
    await log.flush();
    return { ok: true };
  });
  return "busy" in r ? { ok: false, error: "Busy with a poll, try again in a few seconds" } : r;
}

export async function approvePending(id: string): Promise<{ ok: boolean; error?: string }> {
  const r = await withMirrorLock(async () => {
    const log = new Logger();
    const s = await loadState();
    try {
      const c = await mirrorConfig();
      if (!c.enabled) return { ok: false, error: "MIRROR_ENABLED is false" };
      const pending = await loadPending();
      const p = pending.find((x) => x.id === id);
      if (!p) return { ok: false, error: "That approval is gone (already handled or expired)" };
      await savePending(pending.filter((x) => x.id !== id));
      if (p.expiresAt <= Date.now()) {
        log.add(`Approval expired: ${p.intent.side} ${p.intent.symbol}`, "warn");
        return { ok: false, error: "It expired (5 minutes)" };
      }
      log.add(`Approved: ${p.intent.side} ${p.intent.symbol} (leg ${p.intent.leg})`);
      // Placed now with a fresh quote and a fresh read of my position.
      await execute({ c, sizing: sizingOf(s, c), s, log, mode: "auto" }, p.intent, p.herPrice, "auto", p.herFillAt ?? null);
      return { ok: true };
    } catch (e) {
      log.add(`Approve failed: ${(e as Error).message}`, "error");
      return { ok: false, error: (e as Error).message };
    } finally {
      await saveState(s);
      await log.flush();
    }
  });
  return "busy" in r ? { ok: false, error: "Busy with a poll, try again in a few seconds" } : r;
}

export async function rejectPending(id: string): Promise<{ ok: boolean; error?: string }> {
  const pending = await loadPending();
  const p = pending.find((x) => x.id === id);
  if (!p) return { ok: false, error: "That approval is gone" };
  await savePending(pending.filter((x) => x.id !== id));
  const log = new Logger();
  log.add(`Rejected: ${p.intent.side} ${p.intent.symbol} (leg ${p.intent.leg})`);
  await log.flush();
  return { ok: true };
}

export async function setMirrorMode(mode: string): Promise<{ ok: boolean; error?: string }> {
  if (!MIRROR_MODES.includes(mode as MirrorMode)) return { ok: false, error: "Mode must be dry_run, approve or auto" };
  const r = await withMirrorLock(async () => {
    const s = await loadState();
    const prev = s.mode;
    s.mode = mode as MirrorMode;
    await saveState(s);
    const log = new Logger();
    log.add(`Mode ${prev ?? "(env default)"} → ${mode}`, "warn");
    await log.flush();
    return { ok: true };
  });
  return "busy" in r ? { ok: false, error: "Busy with a poll, try again in a few seconds" } : r;
}

/**
 * Copy / invert / pause. Switching copy <-> invert while legs hold shares needs resetLegs: those shares stay in
 * Schwab but the mirror stops managing them (they were bought for the other direction). Resuming from a pause
 * records her positions afresh, so trades she made while paused are not copied late.
 */
export async function setDirection(next: string, resetLegs: boolean): Promise<{ ok: boolean; error?: string; legsOpen?: boolean }> {
  if (!["invert", "copy", "paused"].includes(next)) return { ok: false, error: "Choose invert, copy or paused" };
  const r = await withMirrorLock(async () => {
    const s = await loadState();
    const log = new Logger();
    if (next === "paused") {
      if (!s.paused) {
        s.paused = true;
        await savePending([]);
        await tpCancelAll(s, log, await mirrorConfig().catch(() => null), "mirror paused");
        log.add("Paused by you: A-book account is not watched and nothing is placed (pending approvals dropped)", "warn");
      }
    } else {
      const dir = next as Direction;
      const open = Object.keys(s.legs).filter((k) => s.legs[k] > 0);
      if (dir !== s.direction && open.length) {
        if (!resetLegs) return { ok: false, legsOpen: true, error: `The mirror still manages ${open.map((k) => `${s.legs[k]} sh (${k})`).join(", ")} from ${s.direction}` };
        log.add(`Leg counts reset on the switch to ${dir}: ${open.map((k) => `${k} ${s.legs[k]}`).join(", ")} stay in Schwab, no longer managed`, "warn");
        s.legs = emptyLegs();
      }
      if (dir !== s.direction) {
        await savePending([]);
        await tpCancelAll(s, log, await mirrorConfig().catch(() => null), `switched to ${dir}`);
        log.add(`Direction ${s.direction} → ${dir}`, "warn");
        s.direction = dir;
      }
      if (s.paused) {
        s.paused = false;
        s.her = null;
        log.add("Resumed: A-book current positions become the new baseline (nothing the A-book did while paused is traded)", "warn");
      }
    }
    s.lastStatus = null;
    await saveState(s);
    await log.flush();
    return { ok: true };
  });
  return "busy" in r ? { ok: false, error: "Busy with a poll, try again in a few seconds" } : r;
}

/** Extended-hours limit buffer, 0.05–1%. */
/** "Take-profit at her stop" on or off. Off cancels every take-profit at Schwab. */
export async function setStopTp(on: unknown): Promise<{ ok: boolean; error?: string }> {
  if (typeof on !== "boolean") return { ok: false, error: "on must be true or false" };
  const r = await withMirrorLock(async () => {
    const s = await loadState();
    const log = new Logger();
    s.stopTp = on;
    if (!on) await tpCancelAll(s, log, await mirrorConfig().catch(() => null), "take-profit at A-book stop switched off");
    log.add(
      on
        ? `Take-profit at A-book stop ON: a limit order of mine waits at Schwab at A-book stop price (invert, regular hours)${s.direction !== "invert" ? ". Only works in invert: you're on copy" : ""}`
        : "Take-profit at A-book stop OFF: I exit when the A-book does, at market",
      "warn",
    );
    await saveState(s);
    await log.flush();
    return { ok: true };
  });
  return "busy" in r ? busyErr : r;
}

/** "Stop at her profit target" on or off: her profit-target limits become stop orders of mine. Off cancels the resting exits (re-placed without the stops if take-profit is on). */
export async function setTargetStop(on: unknown): Promise<{ ok: boolean; error?: string }> {
  if (typeof on !== "boolean") return { ok: false, error: "on must be true or false" };
  const r = await withMirrorLock(async () => {
    const s = await loadState();
    const log = new Logger();
    s.targetStop = on;
    if (!on) await tpCancelAll(s, log, await mirrorConfig().catch(() => null), "stop at A-book profit target switched off");
    log.add(
      on
        ? `Stop at A-book profit target ON: a stop order of mine waits at Schwab at the A-book's profit-target price (with take-profit on too, both as one OCO; invert, regular hours)${s.direction !== "invert" ? ". Only works in invert: you're on copy" : ""}`
        : "Stop at A-book profit target OFF: when the A-book's profit target fills, I exit at market",
      "warn",
    );
    await saveState(s);
    await log.flush();
    return { ok: true };
  });
  return "busy" in r ? busyErr : r;
}

export async function setExtLimit(raw: unknown): Promise<{ ok: boolean; error?: string }> {
  const v = Number(raw);
  if (!Number.isFinite(v) || v < 0.05 || v > 1) return { ok: false, error: "The buffer must be from 0.05% to 1%" };
  const r = await withMirrorLock(async () => {
    const s = await loadState();
    s.extLimitPct = Math.round(v * 100) / 100;
    await saveState(s);
    const log = new Logger();
    log.add(`Extended-hours limit buffer: ${s.extLimitPct}%`, "warn");
    await log.flush();
    return { ok: true };
  });
  return "busy" in r ? { ok: false, error: "Busy with a poll, try again in a few seconds" } : r;
}

/** Dashboard dollar caps per order and per ticker; 0 or blank = no cap. */
export async function setCaps(raw: { order?: unknown; position?: unknown }): Promise<{ ok: boolean; error?: string }> {
  const val = (x: unknown) => (x === null || x === undefined || String(x).trim() === "" ? 0 : Number(String(x).replace(/[$,\s]/g, "")));
  const order = val(raw.order);
  const position = val(raw.position);
  if (![order, position].every((n) => Number.isFinite(n) && n >= 0)) return { ok: false, error: "Use a dollar amount (blank for no cap)" };
  const r = await withMirrorLock(async () => {
    const s = await loadState();
    s.caps = { order: Math.round(order), position: Math.round(position) };
    await saveState(s);
    const log = new Logger();
    log.add(`Limits: ${capLabel(order > 0 ? order : Infinity, "max order")} · ${capLabel(position > 0 ? position : Infinity, "max position per ticker")}`, "warn");
    await log.flush();
    return { ok: true };
  });
  return "busy" in r ? { ok: false, error: "Busy with a poll, try again in a few seconds" } : r;
}

/** Dashboard sizing: 1 share, N shares, or her shares × N. null goes back to MIRROR_SIZING. */
export async function setSizing(raw: { mode?: string; shares?: unknown; multiplier?: unknown } | null): Promise<{ ok: boolean; error?: string }> {
  let choice: SizingChoice | null = null;
  if (raw && raw.mode === "shares") {
    const n = Number(raw.shares);
    if (!Number.isInteger(n) || n < 1 || n > 100_000) return { ok: false, error: "Shares must be a whole number from 1 to 100,000" };
    choice = { mode: "shares", shares: n };
  } else if (raw && raw.mode === "multiplier") {
    const m = Number(raw.multiplier);
    if (!Number.isFinite(m) || m <= 0 || m > 100) return { ok: false, error: "The multiplier must be above 0 and at most 100" };
    choice = { mode: "multiplier", multiplier: Math.round(m * 1000) / 1000 };
  } else if (raw) return { ok: false, error: "Sizing must be shares or multiplier" };
  const r = await withMirrorLock(async () => {
    const s = await loadState();
    s.sizing = choice;
    await saveState(s);
    const log = new Logger();
    log.add(`Size: ${!choice ? "back to MIRROR_SIZING" : choice.mode === "shares" ? `${choice.shares} share(s) when the A-book opens, then in proportion` : `A-book shares × ${choice.multiplier}`}`, "warn");
    await log.flush();
    return { ok: true };
  });
  return "busy" in r ? { ok: false, error: "Busy with a poll, try again in a few seconds" } : r;
}

export async function setLegShares(raw: Record<string, unknown>): Promise<{ ok: boolean; error?: string }> {
  const next: Legs = {};
  const keys = legKeys(universeOf(await loadState()));
  for (const k of keys) {
    if (raw[k] === undefined) continue;
    const v = Number(raw[k]);
    if (!Number.isInteger(v) || v < 0 || v > 1_000_000) return { ok: false, error: `${k} must be a whole number ≥ 0` };
    next[k] = v;
  }
  const r = await withMirrorLock(async () => {
    const s = await loadState();
    const before = { ...s.legs };
    s.legs = { ...s.legs, ...next };
    // A corrected count becomes the new base: the next change of hers measures from it.
    for (const k of keys) if (before[k] !== s.legs[k]) delete s.legEntry?.[k];
    await saveState(s);
    const log = new Logger();
    log.add(`Leg shares corrected: ${keys.filter((k) => before[k] !== s.legs[k]).map((k) => `${k} ${before[k]} → ${s.legs[k]}`).join(", ") || "no change"}`, "warn");
    await log.flush();
    return { ok: true };
  });
  return "busy" in r ? { ok: false, error: "Busy with a poll, try again in a few seconds" } : r;
}

// ---- Dashboard view ----

export interface MirrorView {
  configError: string | null;
  enabled: boolean;
  mode: MirrorMode;
  modeSource: "dashboard" | "env";
  direction: Direction;
  paused: boolean;
  sizing: string;
  sizingChoice: SizingChoice | null;
  extLimitPct: number;
  tickers: string[];
  symbols: string[];
  opposite: Record<string, string>;
  cutoff: string | null;
  cutoffActive: boolean;
  cutoffLast: string | null;
  /** Tickers the mirror is staying out of until the A-book closes the position the cutoff took it out of. */
  stayOut: string[];
  ordersCutoff: string | null;
  ordersCutoffActive: boolean;
  ordersCutoffLast: string | null;
  entryWindow: EntryWindow | null;
  /** Outside the entry window right now (opens wait). */
  entryClosed: boolean;
  /** The Schwab account the mirror trades. */
  schwabAccount: { last4: string; nickname: string | null; type: string | null } | null;
  caps: string;
  /** The caps in effect, in $ (0 = no cap). */
  capValues: { order: number; position: number } | null;
  her: Positions | null;
  herLive: Positions | null;
  /** Her open positions with average entry and open P/L, per symbol. */
  herDetail: HerDetail | null;
  /** Her round trips today per ticker (null when her fills couldn't be read). */
  herToday: Record<string, DayTrades> | null;
  /** My (B-book) round trips today per ticker, from the mirror's Schwab fills (null when they couldn't be read). */
  myToday: Record<string, DayTrades> | null;
  herError: string | null;
  legs: Legs;
  pending: Pending[];
  mine: { symbol: string; qty: number; avgPrice: number; price: number | null; pl: number | null }[] | null;
  mineError: string | null;
  schwab: { connected: boolean; message: string };
  log: LogLine[];
  lastPollAt: number | null;
  ordersToday: number;
  session: string;
  liveSwitch: boolean;
  health: { listener: Health; cron: Health; alpaca: Health; schwab: Health; copier: Health; firewall: Health; relay: Health; alerts: Health };
  herAlpaca: HerCredsView;
  /** Take-profit at her stop: the setting and the orders waiting at Schwab. */
  stopTp: boolean;
  takeProfits: { symbol: string; side: string; shares: number; filled: number; price: number | null; stopPx: number | null; dry: boolean; orderId: string | null; at: number }[];
  targetStop: boolean;
}

export async function mirrorView(): Promise<MirrorView> {
  const s = await loadState();
  let c: MirrorConfig | null = null;
  let configError: string | null = null;
  try {
    c = await mirrorConfig();
  } catch (e) {
    configError = e instanceof MirrorConfigError ? e.message : String(e);
  }
  const u = universeOf(s);
  // Which Schwab account the mirror trades (cached after the first lookup).
  const schwabAccount = await tradingAccount()
    .then((a) => ({ last4: a.last4, nickname: a.nickname, type: a.type }))
    .catch(() => null);
  let herLive: Positions | null = null;
  let herDetail: HerDetail | null = null;
  let herError: string | null = null;
  let herToday: Record<string, DayTrades> | null = null;
  if (c) {
    try {
      if (!s.paused) ({ positions: herLive, detail: herDetail } = await herPositions(c, u.symbols));
    } catch (e) {
      herError = (e as Error).message;
    }
    try {
      const cfg = c;
      const { dayStart } = etBounds();
      const res = await cached(`mirror:herday:${dayStart}`, 30_000, () => herFills(cfg, new Date(dayStart).toISOString(), u.symbols));
      const skip = skipOf(s);
      const fills = keptHerFills((res.data ?? []).map((f) => ({ ...f, qty: Number(f.qty) })), skip).map((f) => ({ at: Date.parse(f.transaction_time), symbol: f.symbol, qty: (f.side.toLowerCase() === "buy" ? 1 : -1) * f.qty, price: Number(f.price) }));
      // A left-out position still open isn't counted as held either.
      const now: Positions = Object.fromEntries(u.symbols.map((sym) => [sym, ((herLive ?? s.her ?? {})[sym] ?? 0) - (skip.herCarry[sym] ?? 0)]));
      if (res.data) {
        herToday = {};
        for (const sym of u.symbols) {
          const mine = fills.filter((f) => f.symbol === sym);
          herToday[sym] = dayTrades(mine, (now[sym] ?? 0) - mine.reduce((n, f) => n + f.qty, 0));
        }
      }
    } catch {
      herToday = null;
    }
  }
  let mine: MirrorView["mine"] = null;
  let mineError: string | null = null;
  try {
    const acct = await tradingAccount();
    // Schwab positions on the panel: fresh within 15 s (the panel itself refreshes every 5 s from the mirror's own state).
    mine = (await heldStocks(acct, false, 15_000)).filter((h) => u.symbols.includes(h.symbol)).map((h) => {
        const price = h.qty && Number.isFinite(h.marketValue) ? h.marketValue / h.qty : null;
        return { symbol: h.symbol, qty: h.qty, avgPrice: h.avgPrice, price, pl: price === null ? null : Math.round((price - h.avgPrice) * h.qty * 100) / 100 };
      });
  } catch (e) {
    mineError = isAuthError(e) ? "Schwab login expired: reconnect on the Settings page" : (e as Error).message;
  }
  let myToday: MirrorView["myToday"] = null;
  try {
    const { dayStart } = etBounds();
    const today = (await statTrades(s)).filter((t) => !t.dry && t.at >= dayStart && u.symbols.includes(t.symbol));
    myToday = {};
    for (const sym of u.symbols) {
      const fills = today.filter((t) => t.symbol === sym).map((t) => ({ at: t.at, qty: (t.side === "BUY" ? 1 : -1) * t.shares, price: t.price }));
      const held = mine?.find((m) => m.symbol === sym)?.qty ?? 0;
      myToday[sym] = dayTrades(fills, held - fills.reduce((n, f) => n + f.qty, 0));
    }
  } catch {
    myToday = null;
  }
  const ts = await tokenStatus().catch(() => null);
  const schwab = !ts
    ? { connected: false, message: "Couldn't read the Schwab login status" }
    : ts.needsReconnect
      ? { connected: false, message: "Schwab login expired: reconnect on the Settings page" }
      : { connected: true, message: `Connected${ts.refreshDaysLeft !== null ? ` · login good for ${ts.refreshDaysLeft} more days` : ""}` };
  const z = c ? sizingOf(s, c) : null;
  const now = Date.now();
  const ago = (t: number) => {
    const sec = Math.round((now - t) / 1000);
    return sec < 90 ? `${sec}s ago` : sec < 5400 ? `${Math.round(sec / 60)} min ago` : `${Math.round(sec / 3600)} h ago`;
  };
  const beat = await loadBeat();
  const quiet = s.paused || !c?.enabled;
  const listener: Health = !beat
    ? { level: "down", text: "Railway listener: never reported in (not deployed, or wrong CRON_SECRET / MIRROR_POLL_URL)" }
    : now - beat.at > 3 * 60_000
      ? { level: "down", text: `Railway listener: no report since ${ago(beat.at)} (down?). Instant trades are off; the every-minute check still runs` }
      : beat.stream === "connected"
        ? { level: "ok", text: `Railway listener: live on Alpaca's stream${beat.since ? ` since ${formatSince(beat.since)}` : ""} (checked in ${ago(beat.at)})` }
        : beat.stream === "paused"
          ? { level: quiet ? "ok" : "warn", text: "Railway listener: disconnected because the mirror is paused" }
          : beat.stream === "unauthorized"
            ? { level: "down", text: "Railway listener: Alpaca refused A-book keys (re-enter them under A-book Alpaca account)" }
            : { level: "warn", text: `Railway listener: running but ${beat.stream === "connecting" ? "still connecting to" : "disconnected from"} Alpaca's stream${beat.since ? ` (${ago(beat.since)})` : ""}; it keeps retrying` };
  const cronHealth: Health =
    quiet ? { level: "ok", text: `Every-minute check: ${s.paused ? "paused" : "off"}` }
    : !s.lastPollAt || now - s.lastPollAt > 3 * 60_000
      ? { level: "down", text: `Every-minute check: ${s.lastPollAt ? `last ran ${ago(s.lastPollAt)}` : "never ran"} (Vercel cron not reaching it?)` }
      : { level: "ok", text: `Every-minute check: ran ${ago(s.lastPollAt)}` };
  const alpacaHealth: Health = configError
    ? { level: "down", text: `Alpaca: ${configError}` }
    : herError
      ? { level: "down", text: `Alpaca API: ${herError}` }
      : s.paused
        ? { level: "ok", text: "Alpaca API: not checked while paused" }
        : { level: "ok", text: "Alpaca API: OK" };
  const schwabHealth: Health = !schwab.connected ? { level: "down", text: `Schwab: ${schwab.message}` } : mineError ? { level: "warn", text: `Schwab: ${mineError}` } : { level: "ok", text: `Schwab: ${schwab.message}` };
  const mode = c ? modeOf(s, c) : "dry_run";
  const liveOn = process.env.STOCK_LIVE_TRADING === "on";
  const copier: Health = configError
    ? { level: "down", text: `Copier: not running (${configError})` }
    : !c?.enabled
      ? { level: "down", text: "Copier: switched off (MIRROR_ENABLED is false)" }
      : s.paused
        ? { level: "warn", text: "Copier: paused, nothing is watched or placed" }
        : mode !== "dry_run" && !liveOn
          ? { level: "down", text: "Copier: the server live switch (STOCK_LIVE_TRADING) is off, so orders are blocked" }
          : mode === "auto"
            ? { level: "ok", text: `Copier: Auto, ${s.direction === "invert" ? "inverting" : "copying"} the A-book` }
            : { level: "warn", text: mode === "dry_run" ? "Copier: Dry run, no real orders" : "Copier: Approve each, orders wait for your OK" };
  const relaySet = !!process.env.SCHWAB_RELAY_URL?.trim();
  const [blkDirect, blkRelay] = await Promise.all([store().get<string>("schwab:blocked:direct").catch(() => null), store().get<string>("schwab:blocked:relay").catch(() => null)]);
  const firewall: Health =
    blkDirect && (blkRelay || !relaySet)
      ? { level: "down", text: `Schwab firewall: blocked ${ago(Number(blkDirect))}${relaySet ? " on both routes" : ", and no backup route is set up"}` }
      : blkDirect || blkRelay
        ? { level: "warn", text: `Schwab firewall: blocked ${blkDirect ? "from Vercel" : "through the Railway relay"} ${ago(Number(blkDirect ?? blkRelay))}; the other route is working` }
        : { level: "ok", text: "Schwab firewall: no blocks in the last 15 minutes" };
  const relayHealth: Health = relaySet ? { level: "ok", text: "Backup route: Railway relay is set up" } : { level: "warn", text: "Backup route: not set up (SCHWAB_RELAY_URL)" };
  const alertsHealth: Health = alertsConfigured() ? { level: "ok", text: "Phone alerts: set up" } : { level: "warn", text: "Phone alerts: not set up (ALERT_NTFY_URL)" };
  return {
    health: { listener, cron: cronHealth, alpaca: alpacaHealth, schwab: schwabHealth, copier, firewall, relay: relayHealth, alerts: alertsHealth },
    herAlpaca: await herCredsView(),
    stopTp: !!s.stopTp,
    takeProfits: Object.values(s.tp ?? {}).map((t) => ({ symbol: t.symbol, side: t.side, shares: t.shares, filled: t.filled, price: t.price, stopPx: t.stopPx ?? null, dry: t.dry, orderId: t.id, at: t.at })),
    targetStop: !!s.targetStop,
    configError,
    enabled: c?.enabled ?? false,
    mode: c ? modeOf(s, c) : (s.mode ?? "dry_run"),
    modeSource: s.mode ? "dashboard" : "env",
    direction: s.direction,
    paused: s.paused,
    sizing: !z ? "—" : sizingLabel(z),
    sizingChoice: s.sizing,
    extLimitPct: s.extLimitPct ?? DEFAULT_EXT_LIMIT_PCT,
    tickers: u.entries,
    symbols: u.symbols,
    opposite: u.opposite,
    cutoff: s.cutoff,
    cutoffActive: pastCutoff(sessionNow(), s.cutoff),
    cutoffLast: s.cutoffLast ?? s.cutoff ?? null,
    stayOut: [...new Set(Object.keys(s.cutoffOut ?? {}).map((leg) => legHer(leg)))],
    ordersCutoff: s.ordersCutoff ?? null,
    ordersCutoffActive: pastCutoff(sessionNow(), s.ordersCutoff ?? null),
    ordersCutoffLast: s.ordersCutoffLast ?? s.ordersCutoff ?? null,
    entryWindow: s.entryWindow ?? null,
    entryClosed: outsideEntryWindow(sessionNow(), s.entryWindow),
    schwabAccount,
    caps: !z || !c ? "—" : `${capLabel(z.maxOrderDollars, "max order")} · ${capLabel(z.maxPositionDollars, "max position")}`,
    capValues: !z ? null : { order: Number.isFinite(z.maxOrderDollars) ? z.maxOrderDollars : 0, position: Number.isFinite(z.maxPositionDollars) ? z.maxPositionDollars : 0 },
    her: s.her,
    herDetail,
    herToday,
    myToday,
    herLive,
    herError,
    legs: Object.fromEntries(legKeys(u).map((k) => [k, s.legs[k] ?? 0])),
    pending: (await loadPending()).filter((p) => p.expiresAt > Date.now()),
    mine,
    mineError: mineError ?? s.schwabError,
    schwab,
    log: (await loadLog()).slice(0, 100),
    lastPollAt: s.lastPollAt,
    ordersToday: await ordersToday(),
    session: marketSession(sessionNow()),
    liveSwitch: process.env.STOCK_LIVE_TRADING === "on",
  };
}

// ---- P/L view ----

export interface PnlPoint {
  t: number;
  pl: number;
}
export interface PtPoint {
  t: number;
  pts: number;
}
export interface HerPnlFill {
  id: string;
  at: number;
  side: string;
  qty: number;
  symbol: string;
  price: number;
  orderId?: string | null;
}
export interface MirrorPnl {
  kind: PnlKind;
  /** Her account being copied ("Live …1234"): my stats count only trades copied from it. */
  account: string | null;
  /** Points collected today (P/L per share of each trade), hers and mine. */
  points: { her: PtPoint[]; mine: PtPoint[]; error: string | null };
  mine: { today: number | null; week: number | null; skipped: (MirrorTrade & { key: string })[]; trades: (MirrorTrade & { diff: FillDiff; key?: string })[]; curve: PnlPoint[]; error: string | null };
  her: { today: number | null; symbolsToday: number | null; week: number | null; fills: HerPnlFill[]; skipped: HerPnlFill[]; curve: PnlPoint[]; error: string | null };
}

/** Today's and this week's P/L for both accounts, today's curves and the trades on them. */
export async function mirrorPnl(): Promise<MirrorPnl> {
  const s = await loadState();
  let c: MirrorConfig | null = null;
  try {
    c = await mirrorConfig();
  } catch {
    c = null;
  }
  const kind: PnlKind = (c ? modeOf(s, c) : (s.mode ?? "dry_run")) === "dry_run" ? "dry" : "live";
  const { date, dayStart, monday } = etBounds();
  const skip = skipOf(s);
  const ledger = (await loadTrades()).filter((t) => t.dry === (kind === "dry"));
  const skippedMine = ledger.filter((t) => t.at >= dayStart && skip.mine.includes(tradeKey(t))).map((t) => ({ ...t, key: tradeKey(t) }));
  const allKind = ledger.filter((t) => !skip.mine.includes(tradeKey(t)));
  // Stats are for the account being copied: my trades copied from her other account don't count.
  const account = c ? herAccountLabel(c) : null;
  const trades = account ? allKind.filter((t) => tradeAccount(t) === account) : allKind;
  const ownersOf = (d: string) => dayAccounts(allKind, d, etDate);
  const todayOwners = ownersOf(date);
  const wholeDay = !account || (todayOwners.length === 1 && todayOwners[0] === account) || !todayOwners.length;
  const u = universeOf(s);
  const mine: MirrorPnl["mine"] = { today: null, week: null, skipped: skippedMine, trades: trades.filter((t) => t.at >= dayStart).map((t) => ({ ...t, diff: fillDiff(t), key: tradeKey(t) })), curve: [], error: null };
  let mk: Awaited<ReturnType<typeof marks>> | null = null;
  // What I held at the open (live, from Schwab): the dollar curve is rebuilt from it and my fills below.
  let myStart: Positions | null = null;
  try {
    mk = await marks([...u.symbols, ...trades.map((t) => t.symbol)]);
    const { last, prev } = mk;
    mine.today = pnlSince(trades, dayStart, last, prev);
    if (kind === "live" && wholeDay) {
      // What Schwab says: my real fills and positions. Each mirror trade takes its real fill price; fills the
      // mirror didn't place (by hand) are listed too.
      const syms = [...new Set([...u.symbols, ...trades.map((t) => t.symbol)])];
      const real = await mySchwabToday(syms, dayStart, last, prev);
      mine.today = real.pl;
      myStart = real.start;
      const byOrder = new Map<string, Fill[]>();
      for (const f of real.fills) byOrder.set(f.orderId, [...(byOrder.get(f.orderId) ?? []), f]);
      const used = new Set<string>();
      const loose = () => [...byOrder].filter(([id]) => !used.has(id) && !mine.trades.some((t) => String(t.orderId) === id)).map(([id, fs]) => ({ id, time: fs[0].time, symbol: fs[0].symbol, qty: fs.reduce((n, f) => n + f.qty, 0) }));
      mine.trades = oneRecordPerOrder(mine.trades, (id) => byOrder.has(id));
      mine.trades = mine.trades.map((t) => {
        // Its own order id, or (an OCO's fill, booked under the side that filled) the one fill that fits it.
        const id = t.orderId && byOrder.has(String(t.orderId)) ? String(t.orderId) : t.shares > 0 ? looseFillFor(t, loose()) : null;
        const fs = id ? byOrder.get(id) : undefined;
        if (!fs || !id) return t;
        used.add(id);
        const q = fs.reduce((n, f) => n + Math.abs(f.qty), 0);
        const fixed = { ...t, shares: q, price: Math.round((fs.reduce((n, f) => n + Math.abs(f.qty) * f.price, 0) / q) * 10000) / 10000, hops: t.hops ? { ...t.hops, filled: Math.min(...fs.map((f) => f.time)) } : t.hops };
        return { ...fixed, diff: fillDiff(fixed) };
      });
      for (const [id, fs] of byOrder) {
        if (used.has(id)) continue;
        const q = fs.reduce((n, f) => n + f.qty, 0);
        if (!q) continue;
        const shares = Math.abs(q);
        const t: MirrorTrade = {
          at: fs[0].time,
          side: q > 0 ? "BUY" : "SELL",
          symbol: fs[0].symbol,
          shares,
          price: Math.round((fs.reduce((n, f) => n + Math.abs(f.qty) * f.price, 0) / fs.reduce((n, f) => n + Math.abs(f.qty), 0)) * 10000) / 10000,
          dry: false,
          leg: "manual*",
          why: "not placed by the mirror (by hand)",
          orderId: id,
          herAccount: account ?? undefined,
        };
        mine.trades.push({ ...t, diff: fillDiff(t), key: tradeKey(t) });
      }
      mine.trades.sort((a, b) => a.at - b.at);
    }
    const [daily, split] = await Promise.all([store().hgetall<number | string>(K.daily(kind)), store().hgetall<number | string>(K.dailySplit(kind))]);
    const dayPl = (d: string, v: number) => (account ? accountDayPl(ownersOf(d), account, v, () => Number(split?.[`${d}|${account}`] ?? 0)) : v);
    mine.week = Math.round((Object.entries(daily ?? {}).reduce((sum, [d, v]) => (d >= monday && d < date ? sum + dayPl(d, Number(v)) : sum), 0) + mine.today) * 100) / 100;
    mine.curve = wholeDay ? (await loadCurve(date)).map((p) => ({ t: p.t, pl: p[kind] })) : [];
    if (mine.curve.length || mine.trades.length) mine.curve.push({ t: Date.now(), pl: mine.today });
  } catch (e) {
    mine.error = isAuthError(e) ? "Schwab login expired: reconnect on the Settings page" : (e as Error).message;
  }
  const her: MirrorPnl["her"] = { today: null, symbolsToday: null, week: null, fills: [], skipped: [], curve: [], error: null };
  if (!c) her.error = "Alpaca not set up";
  else {
    try {
      const [acct, day, month, fills, pos] = await Promise.all([
        herAccount(c),
        herHistory(c, "1D", "1Min"),
        herHistory(c, "1M", "1D"),
        herFills(c, new Date(dayStart).toISOString(), u.symbols),
        herPositions(c, u.symbols),
      ]);
      her.today = Math.round((acct.equity - acct.lastEquity) * 100) / 100;
      let base: number | null = null;
      month.timestamp.forEach((ts, i) => {
        const v = month.equity[i];
        if (v != null && etParts(ts * 1000).date < monday) base = v;
      });
      her.week = Math.round((acct.equity - (base ?? month.base_value ?? acct.lastEquity)) * 100) / 100;
      her.curve = day.timestamp.map((ts, i) => ({ t: ts * 1000, pl: day.profit_loss[i] })).filter((p): p is PnlPoint => p.pl != null && p.t >= dayStart);
      const allHer = fills.map((f) => ({ id: f.id, at: Date.parse(f.transaction_time), side: f.side, qty: Number(f.qty), symbol: f.symbol, price: Number(f.price), orderId: f.order_id ?? null }));
      her.fills = keptHerFills(allHer, skip);
      her.skipped = allHer.filter((f) => skip.her[f.id]).map((f) => ({ ...f, qty: Math.min(f.qty, skip.her[f.id]) }));
      // A left-out position still open isn't counted as held either.
      const held: Positions = Object.fromEntries(Object.entries(pos.positions).map(([sym, q]) => [sym, q - (skip.herCarry[sym] ?? 0)]));
      if (mk) {
        her.symbolsToday = herSymbolsPnl(held, her.fills, mk.last, mk.prev);
        // What the left-out trades made today comes off the account's day and week (kept per day for the week).
        const out = Math.round((herSymbolsPnl(pos.positions, allHer, mk.last, mk.prev) - her.symbolsToday) * 100) / 100;
        const saved = (await store().hgetall<number | string>(K.skipPl).catch(() => null)) ?? {};
        if (out || saved[date] !== undefined) await store().hset(K.skipPl, date, out).catch(() => undefined);
        const before = Object.entries(saved).reduce((n, [d, v]) => (d >= monday && d < date ? n + Number(v) : n), 0);
        her.today = Math.round((her.today - out) * 100) / 100;
        her.week = Math.round((her.week - out - before) * 100) / 100;
      }
    } catch (e) {
      her.error = (e as Error).message;
    }
  }
  // Each of my trades against the order of hers it mirrored, from her actual fills (see herOrderFor).
  if (her.fills.length) {
    mine.trades = mine.trades.map((t) => {
      if (t.leg.includes("*") || (t.herSymbol && t.herSymbol !== t.symbol)) return t;
      // A catch-up answers no particular fill of hers; a take-profit only her stop filling (see pairWithHer).
      const fixed = pairWithHer(t, her.fills, s.direction);
      return fixed === t ? t : { ...fixed, diff: fillDiff(fixed) };
    });
  }
  // Points: both sides' fills today, marked with 1-minute bar closes and the current marks.
  const points: MirrorPnl["points"] = { her: [], mine: [], error: null };
  try {
    const myFills: PtFill[] = mine.trades.filter((t) => t.shares > 0).map((t) => ({ at: t.at, symbol: t.symbol, buy: t.side === "BUY", qty: t.shares, price: t.price }));
    const herPt: PtFill[] = her.fills.map((f) => ({ at: f.at, symbol: f.symbol, buy: f.side.toLowerCase() === "buy", qty: f.qty, price: f.price }));
    const syms = [...new Set([...[...myFills, ...herPt].map((f) => f.symbol), ...Object.keys(myStart ?? {}).filter((k) => myStart?.[k])])];
    const bars: Record<string, PricePoint[]> = {};
    await Promise.all(
      syms.map(async (sym) => {
        // A bar's close is the price at the end of its minute.
        const b = (await cachedMinuteBars(sym, date, 60_000)).data ?? [];
        bars[sym] = b.map((x) => ({ t: x.time * 1000 + 60_000, p: x.close }));
      }),
    );
    const now = Date.now();
    const last = mk?.last ?? {};
    points.mine = pointsCurve(myFills, bars, now, last);
    // Live: my dollar curve rebuilt from my Schwab fills at 1-minute closes (ends at "Me today" exactly).
    if (myStart && mine.today !== null) {
      const c = dollarCurve(myFills, bars, now, last, myStart, mk?.prev ?? {}, dayStart);
      if (c.length) {
        c[c.length - 1].pl = mine.today;
        mine.curve = c;
      }
    }
    points.her = pointsCurve(herPt, bars, now, last);
  } catch (e) {
    points.error = (e as Error).message;
  }
  // Keep today's summary with the exact pairing above, so the history table shows it after the ledger moves on.
  if (her.fills.length) {
    const rows = fillDays(mine.trades, etDate);
    // Today's rows replace all of today's saved ones (a row from a miscounted fill doesn't linger).
    const keep = new Set(rows.map(fillDayKey));
    const stale = Object.keys((await store().hgetall(K.fillDays).catch(() => null)) ?? {}).filter((k) => k.startsWith(`${date}|`) && !keep.has(k) && rows.some((r) => k.endsWith(`|${r.dry ? "dry" : "live"}`)));
    await Promise.all([...rows.map((d) => store().hset(K.fillDays, fillDayKey(d), JSON.stringify(d))), ...stale.map((k) => store().hdel(K.fillDays, k))]).catch(() => undefined);
  }
  return { kind, account, mine, her, points };
}

/**
 * Every day's fills, hers vs mine, newest first: one row per day, account copied from and live / dry run.
 * The summary saved by the P/L view (my real fills against the A-book's, the same numbers as its fills table)
 * wins; days only the trade ledger has are estimated from it (see mergeFillDays).
 */
export async function mirrorFillHistory(): Promise<FillDay[]> {
  const computed = fillDays((await statTrades(await loadState())).map((t) => ({ ...t, diff: fillDiff(t) })), etDate);
  const saved = (await store().hgetall<FillDay | string>(K.fillDays).catch(() => null)) ?? {};
  return mergeFillDays(computed, Object.values(saved).map((v) => (typeof v === "string" ? (JSON.parse(v) as FillDay) : v)));
}

/** Local testing only (MIRROR_ALPACA_MOCK=1): set the fake Alpaca positions, e.g. "TQQQ:100,SQQQ:-20" (and open orders). */
export async function setMockPositions(v: string, order?: string, openOrders?: string, noFill = false): Promise<{ ok: boolean; error?: string }> {
  if (process.env.MIRROR_ALPACA_MOCK !== "1") return { ok: false, error: "Not in mock mode" };
  // Her open orders, e.g. "TQQQ:buy:1040:30" (symbol:side:qty:filled), for the order-in-full test, or a stop:
  // "TQQQ:sell:100:0:stop:44.50:s1" (…:type:stop price:id), or a profit target "TQQQ:sell:100:0:limit:47.25:t1".
  if (openOrders !== undefined)
    await store().set("mirror:mock:orders", openOrders.split(",").filter(Boolean).map((x, i) => {
      const [symbol, side, qty, filled, type, stop, id] = x.split(":");
      return { id: id || (order ? `${order}-${symbol}` : `oo${i}`), symbol, side, qty, filled_qty: filled, type: type || "market", stop_price: type === "limit" ? null : stop || null, limit_price: type === "limit" ? stop || null : null };
    }));
  // Also record the change as her fills (price a little off the mock quote), like Alpaca would.
  const parse = (x: string | null) => Object.fromEntries(String(x ?? "").split(",").filter(Boolean).map((p) => [p.split(":")[0], Number(p.split(":")[1])]));
  const before = parse(await store().get<string>("mirror:mock:positions"));
  const after = parse(v);
  const fills = ((await store().get<unknown[]>("mirror:mock:fills")) ?? []) as unknown[];
  for (const sym of [...new Set([...Object.keys(before), ...Object.keys(after)])]) {
    const dq = (after[sym] ?? 0) - (before[sym] ?? 0);
    if (dq && !noFill) fills.push({ id: `m${Date.now()}${sym}`, order_id: order ? `${order}-${sym}` : undefined, transaction_time: new Date(Date.now() - 2000).toISOString(), symbol: sym, side: dq > 0 ? "buy" : "sell", qty: String(Math.abs(dq)), price: sym === "TQQQ" ? "79.95" : sym === "SQQQ" ? "20.05" : "99.95" });
  }
  await store().set("mirror:mock:fills", fills.slice(-50));
  await store().set("mirror:mock:positions", v);
  return { ok: true };
}
