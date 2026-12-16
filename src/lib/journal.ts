// Trade journal: closed trades and the stats drawn on the P/L page. Pure functions.
import type { ClosedLeg } from "./realized";

export interface JournalTrade {
  id: string;
  /** Session (ET date) the trade finished closing. */
  date: string;
  time: number;
  symbol: string;
  kind: "option" | "stock";
  side: "long" | "short" | "spread";
  /** Realized P/L, net of fees. */
  pl: number;
}

const r2 = (n: number) => Math.round(n * 100) / 100;

/**
 * One trade per entry: every close matched to the same opening order is one trade (a scale-out, or an iron
 * condor with one side stopped and the other expiring, counts once), dated when its last piece closed.
 */
export function journalTrades(closes: ClosedLeg[]): JournalTrade[] {
  const m = new Map<string, JournalTrade & { symbols: Set<string>; sign: number }>();
  for (const c of closes) {
    if (c.realized === null) continue;
    const f = c.fill;
    const key = c.openOrderId ?? `close:${f.orderId}`;
    let t = m.get(key);
    if (!t) {
      t = { id: key, date: f.bookDate, time: f.time, symbol: f.underlying || f.symbol, kind: f.assetType === "OPTION" ? "option" : "stock", side: "long", pl: 0, symbols: new Set(), sign: 0 };
      m.set(key, t);
    }
    t.pl += c.realized;
    t.symbols.add(f.symbol);
    // Sold to close = it was long; bought to close = it was short.
    t.sign = f.qty < 0 ? 1 : -1;
    if (f.bookDate > t.date || (f.bookDate === t.date && f.time > t.time)) {
      t.date = f.bookDate;
      t.time = f.time;
    }
  }
  return [...m.values()]
    .map(({ symbols, sign, ...t }) => ({ ...t, pl: r2(t.pl), side: symbols.size > 1 ? ("spread" as const) : sign > 0 ? ("long" as const) : ("short" as const) }))
    .sort((a, b) => b.time - a.time);
}

export interface JournalDay {
  date: string;
  pl: number;
  trades: number;
  wins: number;
  /** Running total through this day. */
  cum: number;
}

export interface JournalStats {
  net: number;
  trades: number;
  wins: number;
  losses: number;
  flat: number;
  /** Wins ÷ (wins + losses), 0–100; null with no decided trade. */
  winPct: number | null;
  /** Average P/L per trade. */
  expectancy: number | null;
  /** Gross wins ÷ gross losses; null with no losing trade. */
  profitFactor: number | null;
  avgWin: number | null;
  /** Negative. */
  avgLoss: number | null;
  winLoss: number | null;
  days: JournalDay[];
  dayWins: number;
  dayLosses: number;
  dayFlat: number;
  dayWinPct: number | null;
  /** Largest fall of the running total from a high (positive $). */
  maxDrawdown: number;
  /** Net P/L ÷ max drawdown; null with no drawdown. */
  recovery: number | null;
  score: { total: number; axes: { name: string; value: number }[] } | null;
}

const clamp = (x: number) => Math.max(0, Math.min(1, x));

/**
 * Edge score, 0–100: the average of six parts, each scaled 0–100 against a fixed bar.
 * Win % (60% = 100) · Profit factor (1.0 = 0, 2.5 = 100) · Avg win/loss (0.5 = 0, 2.5 = 100) ·
 * Recovery, net ÷ max drawdown (3.5 = 100) · Day win % (60% = 100) ·
 * Consistency, how little the profit leans on the best day (best day ≤ 10% of winning days' total = 100, ≥ 70% = 0).
 */
export function edgeScore(s: Omit<JournalStats, "score">): JournalStats["score"] {
  if (s.wins + s.losses < 5) return null;
  const winDays = s.days.filter((d) => d.pl > 0);
  const best = Math.max(0, ...winDays.map((d) => d.pl));
  const winSum = winDays.reduce((n, d) => n + d.pl, 0);
  const axes = [
    { name: "Win %", value: clamp((s.winPct ?? 0) / 60) },
    { name: "Profit factor", value: s.profitFactor === null ? (s.net > 0 ? 1 : 0) : clamp((s.profitFactor - 1) / 1.5) },
    { name: "Avg win/loss", value: s.winLoss === null ? (s.wins ? 1 : 0) : clamp((s.winLoss - 0.5) / 2) },
    { name: "Recovery", value: s.recovery === null ? (s.net > 0 ? 1 : 0) : clamp(s.recovery / 3.5) },
    { name: "Day win %", value: clamp((s.dayWinPct ?? 0) / 60) },
    { name: "Consistency", value: winSum > 0 ? clamp(1 - (best / winSum - 0.1) / 0.6) : 0 },
  ].map((a) => ({ ...a, value: Math.round(a.value * 100) }));
  return { total: Math.round(axes.reduce((n, a) => n + a.value, 0) / axes.length), axes };
}

export function journalStats(trades: JournalTrade[]): JournalStats {
  const wins = trades.filter((t) => t.pl > 0);
  const losses = trades.filter((t) => t.pl < 0);
  const grossWin = wins.reduce((n, t) => n + t.pl, 0);
  const grossLoss = -losses.reduce((n, t) => n + t.pl, 0);
  const net = r2(grossWin - grossLoss);
  const byDay = new Map<string, JournalDay>();
  for (const t of trades) {
    const d = byDay.get(t.date) ?? { date: t.date, pl: 0, trades: 0, wins: 0, cum: 0 };
    d.pl += t.pl;
    d.trades++;
    if (t.pl > 0) d.wins++;
    byDay.set(t.date, d);
  }
  const days = [...byDay.values()].sort((a, b) => a.date.localeCompare(b.date));
  let cum = 0;
  let peak = 0;
  let maxDrawdown = 0;
  for (const d of days) {
    d.pl = r2(d.pl);
    cum = r2(cum + d.pl);
    d.cum = cum;
    peak = Math.max(peak, cum);
    maxDrawdown = Math.max(maxDrawdown, r2(peak - cum));
  }
  const dayWins = days.filter((d) => d.pl > 0).length;
  const dayLosses = days.filter((d) => d.pl < 0).length;
  const avgWin = wins.length ? r2(grossWin / wins.length) : null;
  const avgLoss = losses.length ? r2(-grossLoss / losses.length) : null;
  const base = {
    net,
    trades: trades.length,
    wins: wins.length,
    losses: losses.length,
    flat: trades.length - wins.length - losses.length,
    winPct: wins.length + losses.length ? Math.round((wins.length / (wins.length + losses.length)) * 1000) / 10 : null,
    expectancy: trades.length ? r2(net / trades.length) : null,
    profitFactor: grossLoss > 0 ? r2(grossWin / grossLoss) : null,
    avgWin,
    avgLoss,
    winLoss: avgWin !== null && avgLoss !== null && avgLoss < 0 ? r2(avgWin / -avgLoss) : null,
    days,
    dayWins,
    dayLosses,
    dayFlat: days.length - dayWins - dayLosses,
    dayWinPct: dayWins + dayLosses ? Math.round((dayWins / (dayWins + dayLosses)) * 1000) / 10 : null,
    maxDrawdown,
    recovery: maxDrawdown > 0 ? r2(net / maxDrawdown) : null,
  };
  return { ...base, score: edgeScore(base) };
}

/** A month as calendar weeks (Sunday first): each day's cell (null outside the month) and the week's totals. */
export function monthGrid(month: string, days: JournalDay[]): { cells: ({ date: string; day: JournalDay | null } | null)[]; pl: number; traded: number }[] {
  const [y, m] = month.split("-").map(Number);
  const byDate = new Map(days.map((d) => [d.date, d]));
  const first = new Date(Date.UTC(y, m - 1, 1)).getUTCDay();
  const count = new Date(Date.UTC(y, m, 0)).getUTCDate();
  const weeks: ReturnType<typeof monthGrid> = [];
  for (let i = -first; i < count; i += 7) {
    const cells = Array.from({ length: 7 }, (_, k) => {
      const n = i + k + 1;
      if (n < 1 || n > count) return null;
      const date = `${month}-${String(n).padStart(2, "0")}`;
      return { date, day: byDate.get(date) ?? null };
    });
    const traded = cells.filter((c) => c?.day);
    weeks.push({ cells, pl: r2(traded.reduce((s, c) => s + (c?.day?.pl ?? 0), 0)), traded: traded.length });
  }
  return weeks;
}
