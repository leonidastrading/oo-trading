// Inverse mirror engine (server only): polls her Alpaca account, diffs it, and places, queues or simulates the
// opposite trades in my Schwab account. Reuses the app's Schwab login, account selection, quotes and order
// client; every order still passes the order guard (equity only, one account) and STOCK_LIVE_TRADING.
import "server-only";
import { kv } from "../kv";
import { tokenStatus } from "../schwab/tokens";
import { schwabOrder } from "../schwab/trading";
import { heldStocks, stockQuotes, tradingAccount, type TradingAccount } from "../stocks/engine";
import { etParts } from "../time";
import { herFills, herPositions } from "./alpaca";
import { MirrorConfigError, mirrorConfig, MIRROR_MODES, type MirrorConfig, type MirrorMode } from "./config";
import { diffPositions, emptyLegs, LEG_KEYS, marketSession, MIRROR_SYMBOLS, mirrorOrder, sizeBuy, type Intent, type Legs, type MirrorSymbol, type Positions } from "./logic";

const K = {
  state: "mirror:state",
  pending: "mirror:pending",
  log: "mirror:log",
  lock: "mirror:lock",
  orders: (date: string) => `mirror:orders:${date}`,
};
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
  lastFillPrice: Partial<Record<MirrorSymbol, number>>;
  /** Mode chosen on the dashboard; wins over MIRROR_MODE. */
  mode: MirrorMode | null;
  lastPollAt: number | null;
  /** The last status line logged (so an unchanged "disabled" / error isn't logged every minute). */
  lastStatus: string | null;
  schwabError: string | null;
}

export interface Pending {
  id: string;
  intent: Intent;
  herPrice: number | null;
  createdAt: number;
  expiresAt: number;
}

export interface LogLine {
  at: number;
  level: "info" | "trade" | "warn" | "error";
  text: string;
}

const store = () => kv();
const fresh = (): MirrorState => ({ her: null, legs: emptyLegs(), cursor: null, seenFills: [], lastFillPrice: {}, mode: null, lastPollAt: null, lastStatus: null, schwabError: null });

async function loadState(): Promise<MirrorState> {
  const s = await store().get<MirrorState | string>(K.state);
  const v = typeof s === "string" ? (JSON.parse(s) as MirrorState) : s;
  return { ...fresh(), ...(v ?? {}), legs: { ...emptyLegs(), ...(v?.legs ?? {}) } };
}
const saveState = (s: MirrorState) => store().set(K.state, JSON.stringify(s));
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
    const old = await loadLog();
    await store().set(K.log, JSON.stringify([...this.lines.reverse(), ...old].slice(0, LOG_MAX)));
    this.lines = [];
  }
}

/** Run `fn` holding the mirror lock (~50 s), so overlapping polls / approvals can't double-trade. */
async function withMirrorLock<T>(fn: () => Promise<T>): Promise<T | { busy: true }> {
  const ok = await store().set(K.lock, String(Date.now()), { px: 50_000, nx: true });
  if (!ok) return { busy: true };
  try {
    return await fn();
  } finally {
    await store().del(K.lock);
  }
}

/** Clock for market hours; a fixed test time only with the local Alpaca mock. */
const sessionNow = () => (process.env.MIRROR_ALPACA_MOCK === "1" && process.env.STOCKS_FAKE_NOW ? Date.parse(process.env.STOCKS_FAKE_NOW) : Date.now());

const isAuthError = (e: unknown) => /reconnect|refresh token|invalid_grant|unauthorized|401|login/i.test((e as Error)?.message ?? "");
const modeOf = (s: MirrorState, c: MirrorConfig): MirrorMode => s.mode ?? c.envMode;
const today = () => etParts(Date.now()).date;

async function ordersToday(): Promise<number> {
  return Number((await store().get<number | string>(K.orders(today()))) ?? 0);
}
async function countOrder() {
  await store().incr(K.orders(today()), 3 * 86_400);
}

async function myHeld(acct: TradingAccount, symbol: MirrorSymbol): Promise<number> {
  const held = await heldStocks(acct, true);
  return held.find((h) => h.symbol === symbol)?.qty ?? 0;
}

interface Ctx {
  c: MirrorConfig;
  s: MirrorState;
  log: Logger;
  mode: MirrorMode;
}

/**
 * Carry out one intent in the given mode. dry_run: log it with a real quote and update the legs as if filled.
 * approve: queue it (sized again with a fresh quote when approved). auto: place it now.
 */
async function execute(ctx: Ctx, intent: Intent, herPrice: number | null, mode: MirrorMode): Promise<void> {
  const { c, s, log } = ctx;
  const label = `${intent.side} ${intent.symbol} (leg ${intent.leg}; ${intent.why})`;
  const session = marketSession(sessionNow());
  if (session === "closed") {
    log.add(`Market closed: skipped ${label}`, "warn");
    return;
  }
  if (mode === "approve") {
    const pending = await loadPending();
    pending.push({ id: `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`, intent, herPrice, createdAt: Date.now(), expiresAt: Date.now() + PENDING_TTL_MS });
    await savePending(pending);
    log.add(`Waiting for approval (5 min): ${label}${intent.shares ? `, ${intent.shares} sh` : ""}`, "trade");
    return;
  }
  if ((await ordersToday()) >= c.maxOrdersPerDay) {
    log.add(`Daily order limit (${c.maxOrdersPerDay}) reached: skipped ${label}`, "warn");
    return;
  }
  let acct: TradingAccount;
  let bid = 0;
  let ask = 0;
  let held = 0;
  try {
    acct = await tradingAccount();
    const q = (await stockQuotes([intent.symbol]))[intent.symbol];
    bid = q?.bid ?? q?.last ?? 0;
    ask = q?.ask ?? q?.last ?? 0;
    held = await myHeld(acct, intent.symbol); // re-read my position right before the order
    s.schwabError = null;
  } catch (e) {
    const msg = (e as Error).message;
    s.schwabError = isAuthError(e) ? "Schwab login expired: reconnect on the Settings page" : msg;
    log.add(`${isAuthError(e) ? "Schwab login expired, reconnect in Settings" : `Schwab error: ${msg}`}. Skipped ${label}`, "error");
    return;
  }
  let shares: number;
  if (intent.side === "BUY") {
    const z = sizeBuy(c.sizing, ask, intent.herShares, herPrice, held);
    if (z.shares === 0) {
      log.add(`Skipped ${label}: ${z.why}`, "warn");
      return;
    }
    shares = z.shares;
    if (z.why) log.add(`${intent.symbol} size ${z.why}`);
  } else {
    // A sell only closes shares the mirror opened (the leg), and never more than Schwab says I hold. In a dry
    // run the legs are simulated, so only the leg limits it.
    shares = mode === "dry_run" ? (intent.shares ?? 0) : Math.min(intent.shares ?? 0, Math.max(held, 0));
    if (shares <= 0) {
      log.add(`Skipped ${label}: Schwab shows ${held} ${intent.symbol} held`, "warn");
      return;
    }
  }
  const order = mirrorOrder(intent.side, intent.symbol, shares, session, bid, ask);
  const how = session === "regular" ? "at market" : `limit ${order.price} (extended hours)`;
  if (mode === "dry_run") {
    log.add(`DRY RUN — would ${intent.side} ${shares} ${intent.symbol} ${how} · bid ${bid} / ask ${ask} · leg ${intent.leg}; ${intent.why}`, "trade");
  } else {
    try {
      const r = await schwabOrder("POST", `/trader/v1/accounts/${acct.hash}/orders`, order);
      log.add(`Sent ${intent.side} ${shares} ${intent.symbol} ${how} · Schwab order ${r.orderId ?? "(no id)"} · account ••${acct.last4} · leg ${intent.leg}; ${intent.why}`, "trade");
    } catch (e) {
      const msg = (e as Error).message;
      if (isAuthError(e)) s.schwabError = "Schwab login expired: reconnect on the Settings page";
      log.add(`Order refused (${intent.side} ${shares} ${intent.symbol}): ${isAuthError(e) ? "Schwab login expired, reconnect in Settings" : msg}`, "error");
      return;
    }
  }
  await countOrder();
  s.legs[intent.leg] = Math.max(0, (s.legs[intent.leg] ?? 0) + (intent.side === "BUY" ? shares : -shares));
}

/** One poll: read her account, diff it, act on the changes. Called by the cron every minute. */
export async function pollMirror(source: "cron" | "stream" = "cron"): Promise<{ ok: boolean; busy?: boolean; error?: string; intents?: number }> {
  const r = await withMirrorLock(async () => {
    const log = new Logger();
    const s = await loadState();
    s.lastPollAt = Date.now();
    const status = (text: string, level: LogLine["level"]) => {
      if (s.lastStatus !== text) log.add(text, level);
      s.lastStatus = text;
    };
    let c: MirrorConfig;
    try {
      c = mirrorConfig();
    } catch (e) {
      status(`Not running: ${(e as Error).message}`, "error");
      await saveState(s);
      await log.flush();
      return { ok: false, error: (e as Error).message };
    }
    if (!c.enabled) {
      status("MIRROR_ENABLED is false: watching nothing, placing nothing", "warn");
      await saveState(s);
      await log.flush();
      return { ok: true, intents: 0 };
    }
    const mode = modeOf(s, c);
    try {
      // Pending approvals older than 5 minutes lapse.
      const pending = await loadPending();
      const live = pending.filter((p) => p.expiresAt > Date.now());
      for (const p of pending.filter((x) => x.expiresAt <= Date.now())) log.add(`Approval expired: ${p.intent.side} ${p.intent.symbol} (leg ${p.intent.leg})`, "warn");
      if (live.length !== pending.length) await savePending(live);

      const { positions, prices } = await herPositions(c);
      const fills = await herFills(c, s.cursor);
      const seen = new Set(s.seenFills);
      for (const f of fills) {
        if (seen.has(f.id)) continue;
        seen.add(f.id);
        const px = Number(f.price);
        if (Number.isFinite(px)) s.lastFillPrice[f.symbol as MirrorSymbol] = px;
        log.add(`Her fill: ${f.side.toUpperCase()} ${f.qty} ${f.symbol} @ ${f.price}`);
        if (!s.cursor || f.transaction_time > s.cursor) s.cursor = f.transaction_time;
      }
      s.seenFills = [...seen].slice(-300);

      const d = diffPositions(s.her, positions, s.legs);
      if (d.baselined.length) log.add(`Baseline recorded (no trade): ${d.baselined.map((x) => `${x} ${positions[x] ?? 0}`).join(", ")}`);
      for (const n of d.notes) log.add(n);
      if (d.intents.length && source === "stream") log.add("Triggered at once by her fill (Railway listener)");
      const ctx: Ctx = { c, s, log, mode };
      for (const i of d.intents) await execute(ctx, i, s.lastFillPrice[i.herSymbol] ?? prices[i.herSymbol] ?? null, mode);
      s.her = { ...positions };
      status(`Running (${mode.replace("_", " ")})`, "info");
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

export async function approvePending(id: string): Promise<{ ok: boolean; error?: string }> {
  const r = await withMirrorLock(async () => {
    const log = new Logger();
    const s = await loadState();
    try {
      const c = mirrorConfig();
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
      await execute({ c, s, log, mode: "auto" }, p.intent, p.herPrice, "auto");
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

export async function setLegShares(raw: Record<string, unknown>): Promise<{ ok: boolean; error?: string }> {
  const next: Partial<Legs> = {};
  for (const k of LEG_KEYS) {
    if (raw[k] === undefined) continue;
    const v = Number(raw[k]);
    if (!Number.isInteger(v) || v < 0 || v > 1_000_000) return { ok: false, error: `${k} must be a whole number ≥ 0` };
    next[k] = v;
  }
  const r = await withMirrorLock(async () => {
    const s = await loadState();
    const before = { ...s.legs };
    s.legs = { ...s.legs, ...next };
    await saveState(s);
    const log = new Logger();
    log.add(`Leg shares corrected: ${LEG_KEYS.filter((k) => before[k] !== s.legs[k]).map((k) => `${k} ${before[k]} → ${s.legs[k]}`).join(", ") || "no change"}`, "warn");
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
  sizing: string;
  caps: string;
  her: Positions | null;
  herLive: Positions | null;
  herError: string | null;
  legs: Legs;
  pending: Pending[];
  mine: { symbol: string; qty: number; avgPrice: number }[] | null;
  mineError: string | null;
  schwab: { connected: boolean; message: string };
  log: LogLine[];
  lastPollAt: number | null;
  ordersToday: number;
  maxOrdersPerDay: number | null;
  session: string;
  liveSwitch: boolean;
}

export async function mirrorView(): Promise<MirrorView> {
  const s = await loadState();
  let c: MirrorConfig | null = null;
  let configError: string | null = null;
  try {
    c = mirrorConfig();
  } catch (e) {
    configError = e instanceof MirrorConfigError ? e.message : String(e);
  }
  let herLive: Positions | null = null;
  let herError: string | null = null;
  if (c) {
    try {
      herLive = (await herPositions(c)).positions;
    } catch (e) {
      herError = (e as Error).message;
    }
  }
  let mine: MirrorView["mine"] = null;
  let mineError: string | null = null;
  try {
    const acct = await tradingAccount();
    mine = (await heldStocks(acct)).filter((h) => (MIRROR_SYMBOLS as readonly string[]).includes(h.symbol)).map((h) => ({ symbol: h.symbol, qty: h.qty, avgPrice: h.avgPrice }));
  } catch (e) {
    mineError = isAuthError(e) ? "Schwab login expired: reconnect on the Settings page" : (e as Error).message;
  }
  const ts = await tokenStatus().catch(() => null);
  const schwab = !ts
    ? { connected: false, message: "Couldn't read the Schwab login status" }
    : ts.needsReconnect
      ? { connected: false, message: "Schwab login expired: reconnect on the Settings page" }
      : { connected: true, message: `Connected${ts.refreshDaysLeft !== null ? ` · login good for ${ts.refreshDaysLeft} more days` : ""}` };
  const z = c?.sizing;
  return {
    configError,
    enabled: c?.enabled ?? false,
    mode: c ? modeOf(s, c) : (s.mode ?? "dry_run"),
    modeSource: s.mode ? "dashboard" : "env",
    sizing: !z ? "—" : z.mode === "shares" ? `${z.shares} share(s) per add` : z.mode === "match" ? `match her dollars × ${z.ratio}` : `$${z.fixedDollars} per add`,
    caps: !z || !c ? "—" : `max $${z.maxOrderDollars}/order · $${z.maxPositionDollars} per ETF · ${c.maxOrdersPerDay} orders/day`,
    her: s.her,
    herLive,
    herError,
    legs: s.legs,
    pending: (await loadPending()).filter((p) => p.expiresAt > Date.now()),
    mine,
    mineError: mineError ?? s.schwabError,
    schwab,
    log: (await loadLog()).slice(0, 100),
    lastPollAt: s.lastPollAt,
    ordersToday: await ordersToday(),
    maxOrdersPerDay: c?.maxOrdersPerDay ?? null,
    session: marketSession(sessionNow()),
    liveSwitch: process.env.STOCK_LIVE_TRADING === "on",
  };
}

/** Local testing only (MIRROR_ALPACA_MOCK=1): set the fake Alpaca positions, e.g. "TQQQ:100,SQQQ:-20". */
export async function setMockPositions(v: string): Promise<{ ok: boolean; error?: string }> {
  if (process.env.MIRROR_ALPACA_MOCK !== "1") return { ok: false, error: "Not in mock mode" };
  await store().set("mirror:mock:positions", v);
  return { ok: true };
}
