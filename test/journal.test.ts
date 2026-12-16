import { describe, expect, it } from "vitest";
import { journalStats, journalTrades, monthGrid, type JournalTrade } from "@/lib/journal";
import type { ClosedLeg, Fill } from "@/lib/realized";

const leg = (o: Partial<Fill>, realized: number | null, openOrderId?: string): ClosedLeg => ({
  fill: { id: "x", time: 1000, orderId: "c1", type: "TRADE", symbol: "TQQQ", assetType: "EQUITY", underlying: "TQQQ", expiration: null, putCall: null, strike: null, qty: -100, price: 1, fees: 0, schwabFees: 0, cash: 0, effect: "CLOSING", bookDate: "2026-12-15", settlement: false, ...o },
  closedQty: 100,
  realized,
  openOrderId,
});

describe("journalTrades", () => {
  it("one trade per entry: closes of the same opening order add up, dated at the last close", () => {
    const t = journalTrades([leg({ time: 1000 }, 10, "o1"), leg({ time: 5000, orderId: "c2", bookDate: "2026-12-16" }, -4, "o1"), leg({ qty: 100, orderId: "c3" }, 7, "o2"), leg({}, null, "o3")]);
    expect(t).toHaveLength(2);
    expect(t.find((x) => x.id === "o1")).toMatchObject({ pl: 6, date: "2026-12-16", side: "long", kind: "stock" });
    expect(t.find((x) => x.id === "o2")).toMatchObject({ pl: 7, side: "short" });
  });
  it("several option symbols under one entry is a spread", () => {
    const o = { assetType: "OPTION", underlying: "SPX" };
    const [t] = journalTrades([leg({ ...o, symbol: "SPXW A" }, 50, "o1"), leg({ ...o, symbol: "SPXW B", qty: 1 }, -20, "o1")]);
    expect(t).toMatchObject({ symbol: "SPX", kind: "option", side: "spread", pl: 30 });
  });
});

describe("journalStats", () => {
  const T = (date: string, pl: number, i = 0): JournalTrade => ({ id: `${date}-${pl}-${i}`, date, time: Date.parse(date) + i, symbol: "X", kind: "stock", side: "long", pl });
  const trades = [T("2026-11-09", 300), T("2026-11-09", -100, 1), T("2026-11-10", -100), T("2026-11-11", -100), T("2026-11-12", 400), T("2026-11-13", 0)];
  const s = journalStats(trades);
  it("trade and day numbers", () => {
    expect(s).toMatchObject({ net: 400, trades: 6, wins: 2, losses: 3, flat: 1, winPct: 40, expectancy: 66.67, profitFactor: 2.33, avgWin: 350, avgLoss: -100, winLoss: 3.5, dayWins: 2, dayLosses: 2, dayFlat: 1, dayWinPct: 50 });
  });
  it("running total, drawdown and recovery", () => {
    expect(s.days.map((d) => d.cum)).toEqual([200, 100, 0, 400, 400]);
    expect(s.maxDrawdown).toBe(200);
    expect(s.recovery).toBe(2);
  });
  it("score: six parts 0-100, none with too few trades", () => {
    expect(s.score?.axes.map((a) => a.name)).toEqual(["Win %", "Profit factor", "Avg win/loss", "Recovery", "Day win %", "Consistency"]);
    expect(s.score?.axes.every((a) => a.value >= 0 && a.value <= 100)).toBe(true);
    expect(s.score?.axes[0].value).toBe(67);
    expect(journalStats(trades.slice(0, 3)).score).toBeNull();
    expect(journalStats([])).toMatchObject({ net: 0, winPct: null, profitFactor: null, recovery: null });
  });
  it("month grid: Sunday-first weeks with totals", () => {
    const g = monthGrid("2026-11", s.days);
    expect(g).toHaveLength(5);
    expect(g[0].cells[0]?.date).toBe("2026-11-01");
    expect(g[1]).toMatchObject({ pl: 400, traded: 5 });
    expect(g[4].cells.filter(Boolean).map((c) => c!.date)).toEqual(["2026-11-29", "2026-11-30"]);
  });
});
