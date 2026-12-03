import { describe, expect, it } from "vitest";
import { cardToPrefill } from "../src/lib/stocks/scoutCard";
import {
  adoptChecks,
  reopenDryClosed,
  removeDryStops,
  ideaPrefill,
  tradeCapPct,
  orderShares,
  riskSizingActive,
  suggestedStop,
  bracketOrder,
  changeSettings,
  checkStopChange,
  closeOut,
  DEFAULT_SETTINGS,
  effectiveSettings,
  checkAdd,
  overduePostMortems,
  starterShares,
  excessReturn,
  exitByDate,
  parseIdea,
  preTradeChecks,
  shadowSize,
  sizeUpStage,
  sizeUpEligible,
  streakLockUntil,
  summarize,
  weekStart,
  type IdeaInput,
  type Trade,
} from "@/lib/stocks/rules";

// 2026-11-18 is a Wednesday (EST, UTC−5).
const at = (date: string, hh: number, mm = 0) => Date.parse(`${date}T${String(hh + 5).padStart(2, "0")}:${String(mm).padStart(2, "0")}:00Z`);
const NOW = at("2026-11-18", 11);
const idea: IdeaInput = {
  ticker: "AAPL",
  direction: "long",
  entryType: "market",
  stop: 190,
  target: 220,
  thesis: "Breakout above the base on volume.",
  invalidation: "Close back inside the base.",
  days: 10,
  source: "trend scout",
  stage: 1,
  marketBelieves: "Growth is slowing into next year.",
  iBelieve: "Growth re-accelerates on the new product cycle.",
  becauseData: "Channel checks and the last two guidance raises.",
  catalyst: "Q1 earnings call",
  catalystDate: "late January",
};
const quote = { symbol: "AAPL", last: 200, bid: 199.9, ask: 200.1, shortable: true, hardToBorrow: false };
const trade = (o: Partial<Trade>): Trade => ({
  ...idea,
  id: Math.random().toString(36),
  mode: "dry",
  status: "open",
  shares: 1,
  submittedAt: NOW,
  priceAtSubmit: 200,
  initialStop: 190,
  riskPerShare: 10,
  accountValue: 100_000,
  shadowRiskPct: 0.5,
  shadowShares: 50,
  exitBy: "2026-11-30",
  entryPrice: 200,
  stopHistory: [{ at: NOW, stop: 190 }],
  targetHistory: [],
  notes: [],
  ...o,
});
const ctx = (o: Partial<Parameters<typeof preTradeChecks>[0]> = {}) => ({
  idea,
  quote,
  trades: [] as Trade[],
  settings: DEFAULT_SETTINGS,
  killSwitch: false,
  accountValue: 100_000,
  now: NOW,
  ...o,
});
const failed = (c: ReturnType<typeof preTradeChecks>) => c.filter((x) => !x.ok).map((x) => x.name);

describe("stock idea form", () => {
  it("requires every field and refuses a size", () => {
    expect(parseIdea({ ...idea }).errors).toEqual([]);
    const r = parseIdea({ ticker: "", direction: "up", thesis: "", source: "x", shares: 100 });
    expect(r.idea).toBeNull();
    expect(r.errors.join(" ")).toMatch(/Ticker[^]*Direction[^]*Entry type[^]*Thesis[^]*Source[^]*Size[^]*What proves it wrong[^]*Stage[^]*Because of this data[^]*Catalyst is required/);
    expect(parseIdea({ ...idea, entryType: "limit" }).errors).toContain("Limit price is required for a limit entry");
    expect(parseIdea({ ...idea, target: "" }).idea?.target).toBeNull();
    // Stage 3 long needs the late-stage tick; a short at stage 3 doesn't.
    expect(parseIdea({ ...idea, stage: 3 }).errors.join(" ")).toMatch(/Late stage/);
    expect(parseIdea({ ...idea, stage: 3, lateStageAck: true }).errors).toEqual([]);
    expect(parseIdea({ ...idea, stage: 3, direction: "short" }).errors).toEqual([]);
    expect(parseIdea({ ...idea, planAdd: true }).errors.join(" ")).toMatch(/Add trigger/);
    expect(parseIdea({ ...idea, planAdd: true, addTrigger: "Guidance raise at next earnings", crowding: "high" }).idea).toMatchObject({ planAdd: true, crowding: { level: "high", source: "manual" } });
  });
});

describe("pre-trade checks", () => {
  it("passes a good long idea", () => {
    expect(failed(preTradeChecks(ctx()))).toEqual([]);
  });
  it("checks the stop side; any stop distance is allowed", () => {
    expect(failed(preTradeChecks(ctx({ idea: { ...idea, stop: 205 } })))).toContain("Stop side");
    expect(failed(preTradeChecks(ctx({ idea: { ...idea, stop: 199 } })))).not.toContain("Risk to stop"); // 0.5%
    expect(failed(preTradeChecks(ctx({ idea: { ...idea, stop: 140 } })))).not.toContain("Risk to stop"); // 30%
    const short = { ...idea, direction: "short" as const, stop: 210, target: 180 };
    expect(failed(preTradeChecks(ctx({ idea: short })))).toEqual([]);
    expect(failed(preTradeChecks(ctx({ idea: short, quote: { ...quote, hardToBorrow: true } })))).not.toContain("Shortable"); // warning only
    expect(failed(preTradeChecks(ctx({ idea: short, quote: { ...quote, shortable: false } })))).toContain("Shortable");
  });
  it("takes entries any time: market in the regular session, limit only outside it", () => {
    const lim = { ...idea, entryType: "limit" as const, limitPrice: 199 };
    expect(failed(preTradeChecks(ctx({ now: at("2026-11-18", 9, 31) })))).toEqual([]); // market, regular session
    expect(failed(preTradeChecks(ctx({ now: at("2026-11-18", 17) })))).toContain("Session"); // market after hours
    expect(failed(preTradeChecks(ctx({ idea: lim, now: at("2026-11-18", 17) })))).toEqual([]); // limit after hours
    expect(failed(preTradeChecks(ctx({ idea: lim, now: at("2026-11-26", 11) })))).toEqual([]); // limit on Thanksgiving
    expect(failed(preTradeChecks(ctx({ now: at("2026-11-26", 11) })))).toContain("Session");
    expect(failed(preTradeChecks(ctx({ killSwitch: true })))).toContain("Kill switch");
    expect((bracketOrder(lim, 1, "SEAMLESS") as { session: string }).session).toBe("SEAMLESS");
  });
  it("enforces max open, weekly count and one position per ticker (dry and live counted separately)", () => {
    const six = Array.from({ length: 20 }, (_, i) => trade({ ticker: `T${i}`, submittedAt: at("2026-11-10", 11) }));
    expect(failed(preTradeChecks(ctx({ trades: six })))).toContain("Max open ideas");
    const three = Array.from({ length: 20 }, (_, i) => trade({ ticker: `W${i}`, status: "closed", pl: 1 }));
    expect(failed(preTradeChecks(ctx({ trades: three })))).toContain("Ideas this week");
    expect(failed(preTradeChecks(ctx({ trades: three.map((t) => ({ ...t, mode: "live" as const })) })))).toEqual([]);
    expect(failed(preTradeChecks(ctx({ trades: [trade({ submittedAt: at("2026-11-10", 11) })] })))).toContain("One position per ticker");
  });
  it("locks out after a 2% shadow loss this week, and for 2 trading days after 3 losses in a row", () => {
    const loss = (d: string, shadowPl: number) => trade({ ticker: `L${d}${shadowPl}`, status: "closed", pl: -5, shadowPl, exitTime: at(d, 12), submittedAt: at("2026-11-09", 11) });
    expect(failed(preTradeChecks(ctx({ trades: [loss("2026-11-16", -3_100)] })))).toContain("Weekly loss lockout");
    expect(failed(preTradeChecks(ctx({ trades: [loss("2026-11-13", -3_100)] })))).not.toContain("Weekly loss lockout"); // last week
    const streak = [loss("2026-11-16", -10), loss("2026-11-16", -11), loss("2026-11-17", -12)];
    expect(streakLockUntil(streak, "dry")).toBe("2026-11-20");
    expect(failed(preTradeChecks(ctx({ trades: streak })))).toContain("Losing-streak lockout");
    expect(failed(preTradeChecks(ctx({ trades: streak, now: at("2026-11-20", 11) })))).not.toContain("Losing-streak lockout");
  });
});

describe("stops, results and settings", () => {
  it("only tightens stops", () => {
    const t = trade({});
    expect(checkStopChange(t, 185, 200)).toMatch(/tightened/);
    expect(checkStopChange(t, 195, 200)).toBeNull();
    expect(checkStopChange(t, 201, 200)).toMatch(/below/);
    expect(checkStopChange({ ...t, direction: "short", initialStop: 210, stopHistory: [{ at: 0, stop: 210 }] }, 215, 200)).toMatch(/tightened/);
  });
  it("computes P/L, R and shadow P/L", () => {
    const c = closeOut(trade({}), 215, NOW, "target");
    expect(c).toMatchObject({ pl: 15, plPct: 7.5, r: 1.5, shadowPl: 750, exitReason: "target" });
    // Spec example: $1M, entry 50, stop 45 → $10,000 ÷ $5 = 2,000 shares ($100K, 10%).
    expect(shadowSize(1_000_000, { riskPct: 1, maxPositionPct: 15 }, 50, 45)).toMatchObject({ shares: 2000, position: 100_000, positionPct: 10, risk: 10_000, riskPct: 1, capped: false });
    // A tight stop hits the 15% cap: risk comes out below 1%.
    expect(shadowSize(1_000_000, { riskPct: 1, maxPositionPct: 15 }, 50, 48)).toMatchObject({ shares: 3000, positionPct: 15, riskPct: 0.6, capped: true });
    const s = summarize([c, closeOut(trade({ source: "news" }), 190, NOW, "stop")], "dry");
    expect(s).toMatchObject({ trades: 2, wins: 1, totalR: 0.5 });
    expect(s.bySource.map((b) => b.key).sort()).toEqual(["news", "trend scout"]);
    expect(sizeUpEligible({ ...s, trades: 40, avgR: 0.2 }, 0)).toBe(true);
    expect(sizeUpEligible({ ...s, trades: 39, avgR: 0.2 }, 0)).toBe(false);
  });
  it("live: delays loosening 24 hours and applies tightening at once", () => {
    const live = { values: { ...DEFAULT_SETTINGS, dryRun: false }, pending: [] };
    const r = changeSettings(live, { maxOpen: 25, maxPerWeek: 2, shares: 5 }, NOW);
    expect(r.delayed).toEqual(["maxOpen 20 → 25", "shares 1 → 5"]);
    expect(effectiveSettings(r.next, NOW)).toMatchObject({ maxOpen: 20, maxPerWeek: 2, shares: 1 });
    expect(effectiveSettings(r.next, NOW + 24 * 3600_000)).toMatchObject({ maxOpen: 25, shares: 5 });
    expect(changeSettings(null, { maxOpen: 500 }).errors.length).toBe(1);
  });
  it("dry run: every change applies now, but going live waits 24 hours after a raise", () => {
    const r = changeSettings(null, { maxOpen: 50, maxGrossPct: 100 }, NOW);
    expect(r.delayed).toEqual([]);
    expect(effectiveSettings(r.next, NOW)).toMatchObject({ maxOpen: 50, maxGrossPct: 100 });
    expect(changeSettings(r.next, { dryRun: false }, NOW + 3600_000).errors.join(" ")).toMatch(/live is available from/);
    expect(effectiveSettings(changeSettings(r.next, { dryRun: false }, NOW + 24 * 3600_000).next, NOW + 24 * 3600_000).dryRun).toBe(false);
    // Raises queued under the old rule apply at once in dry run.
    const queued = { values: DEFAULT_SETTINGS, pending: [{ key: "maxOpen" as const, value: 50, effectiveAt: NOW + 20 * 3600_000, requestedAt: NOW - 4 * 3600_000 }] };
    expect(effectiveSettings(queued, NOW)).toMatchObject({ maxOpen: 50, loosenedAt: NOW - 4 * 3600_000 });
  });
  it("builds a bracket: entry triggers OCO stop + target", () => {
    const o = bracketOrder(idea, 1) as { orderStrategyType: string; orderLegCollection: { instruction: string }[]; childOrderStrategies: { orderStrategyType: string; childOrderStrategies: { orderType: string }[] }[] };
    expect(o.orderStrategyType).toBe("TRIGGER");
    expect(o.orderLegCollection[0].instruction).toBe("BUY");
    expect(o.childOrderStrategies[0].orderStrategyType).toBe("OCO");
    expect(o.childOrderStrategies[0].childOrderStrategies.map((c) => c.orderType).sort()).toEqual(["LIMIT", "STOP"]);
    const s = bracketOrder({ ...idea, direction: "short", stop: 210, target: null }, 1) as { orderLegCollection: { instruction: string }[]; childOrderStrategies: { orderType: string; orderLegCollection: { instruction: string }[] }[] };
    expect(s.orderLegCollection[0].instruction).toBe("SELL_SHORT");
    expect(s.childOrderStrategies[0]).toMatchObject({ orderType: "STOP" });
    expect(s.childOrderStrategies[0].orderLegCollection[0].instruction).toBe("BUY_TO_COVER");
  });
  it("limits shadow gross and net exposure", () => {
    // 100k account; each open trade 50 sh × 200 = $10k long.
    const longs = Array.from({ length: 5 }, (_, i) => trade({ ticker: `X${i}`, submittedAt: at("2026-11-10", 11) })); // 50% long
    expect(failed(preTradeChecks(ctx({ trades: longs })))).toEqual(expect.arrayContaining(["Net exposure"])); // +65% > 50%
    const shorts = Array.from({ length: 4 }, (_, i) => trade({ ticker: `S${i}`, direction: "short", submittedAt: at("2026-11-10", 11) }));
    expect(failed(preTradeChecks(ctx({ trades: [...longs, ...shorts] })))).toContain("Gross exposure"); // 90% + 15%
  });
  it("size-up stages: 40 trades per step with average R above 0", () => {
    const won = (i: number) => trade({ ticker: `Z${i}`, status: "closed", pl: 1, r: 0.5, exitTime: NOW + i });
    expect(sizeUpStage(Array.from({ length: 39 }, (_, i) => won(i)), "dry", 0).stage).toBe(0);
    expect(sizeUpStage(Array.from({ length: 40 }, (_, i) => won(i)), "dry", 0).label).toMatch(/1\/4/);
    expect(sizeUpStage(Array.from({ length: 85 }, (_, i) => won(i)), "dry", 0).label).toMatch(/1\/2/);
    expect(sizeUpStage(Array.from({ length: 40 }, (_, i) => won(i)), "dry", 1).stage).toBe(0);
  });
  it("scores against SPY and the benchmark ETF", () => {
    // Long AAPL 200 → 215 (+7.5%), SPY 500 → 510 (+2%): +5.5% excess; stop distance 5% → 1.1R.
    const t = trade({ spyEntry: 500, benchmark: "XLK", benchEntry: 100 });
    expect(excessReturn(t, 215, 500, 510)).toEqual({ pct: 5.5, r: 1.1 });
    const c = closeOut(t, 215, NOW, "target", { spy: 510, bench: 104 });
    expect(c).toMatchObject({ spyExit: 510, excess: 5.5, excessR: 1.1, benchExit: 104, benchExcess: 3.5, benchExcessR: 0.7 });
    // Short: stock 200 → 190 (−5%), SPY +2% → excess = 2 − (−5) = +7%.
    const sh = trade({ direction: "short", initialStop: 210, spyEntry: 500 });
    expect(excessReturn(sh, 190, 500, 510)).toEqual({ pct: 7, r: 1.4 });
    // Without an entry mark there's no score.
    expect(closeOut(trade({}), 215, NOW, "target", { spy: 510 }).excess).toBeNull();
    const sum = summarize([c, closeOut(trade({ spyEntry: 500, source: "news" }), 190, NOW, "stop", { spy: 490 })], "dry");
    // Second: −5% vs SPY −2% → −3% (−0.6R). Average (5.5 − 3) / 2 = 1.25%, (1.1 − 0.6) / 2 = 0.25R.
    expect(sum).toMatchObject({ avgExcess: 1.25, avgExcessR: 0.25 });
    expect(sum.bySource.find((b) => b.key === "news")).toMatchObject({ avgExcess: -3, avgExcessR: -0.6 });
    expect(parseIdea({ ...idea, benchmark: "smh" }).idea?.benchmark).toBe("SMH");
    expect(parseIdea({ ...idea, benchmark: "" }).idea?.benchmark).toBeNull();
  });
  it("planned add: 1/3 starter, R on total planned risk, adds only in profit with a stop inside the risk budget", () => {
    expect(starterShares(300, true)).toBe(100);
    expect(starterShares(300, false)).toBe(300);
    // $100k, entry 200, stop 190: full 1% risk = 100 sh (capped by 15% → 75 sh). Starter 25, planned risk 75 × 10 = 750.
    const t = trade({ planAdd: true, addTrigger: "guidance raise", shadowShares: 25, fullShadowShares: 75, plannedRisk: 750, shadowRiskPct: 1 });
    const s15 = { ...DEFAULT_SETTINGS };
    const base = { trade: t, note: "Raised guidance 10%", settings: s15, trades: [t], killSwitch: false, now: NOW };
    const notInProfit = checkAdd({ ...base, last: 199, newStop: 195 });
    expect(notInProfit.checks.find((c) => c.name === "In profit")?.ok).toBe(false);
    // At 210: add 2/3 = 50 sh but the 15% cap leaves (15,000 − 25×200) ÷ 210 = 47 sh. Budget $1,000:
    // stop ≥ (25×200 + 47×210 − 1000) ÷ 72 = 192.64.
    const tooLoose = checkAdd({ ...base, last: 210, newStop: 191 });
    expect(tooLoose.addShadowShares).toBe(47);
    expect(tooLoose.requiredStop).toBe(192.64);
    expect(tooLoose.ok).toBe(false);
    expect(checkAdd({ ...base, last: 210, newStop: 193 }).ok).toBe(true);
    expect(checkAdd({ ...base, last: 210, newStop: 193, trade: { ...t, add: { status: "filled" } as Trade["add"] } }).ok).toBe(false); // one add only
    // P/L on both legs; R on the planned 750: starter 25 × (220 − 200) + add 47 × (220 − 210) = 970 → 1.29R.
    const both = closeOut({ ...t, add: { status: "filled", price: 210, shadowShares: 47, liveShares: 1, note: "", requestedAt: 0, priceAtSubmit: 210, stopAtAdd: 193 } }, 220, NOW, "target");
    expect(both).toMatchObject({ shadowPl: 970, r: 1.29, pl: 30 });
  });
  it("post-mortems: more than 2 overdue (3 trading days) blocks new entries", () => {
    const closedOn = (d: string, pm = false) =>
      trade({ ticker: `P${d}${pm}`, status: "closed", pl: 5, exitTime: at(d, 12), submittedAt: at("2026-11-09", 11), postMortem: pm ? { thesisRight: "yes", catalystHappened: "yes", rightReason: "yes", learned: "x", at: 0 } : null });
    const three = [closedOn("2026-11-12"), closedOn("2026-11-13"), closedOn("2026-11-13")];
    expect(overduePostMortems(three, "dry", NOW).length).toBe(3); // Nov 12/13 + 3 trading days ≤ Nov 18
    expect(failed(preTradeChecks(ctx({ trades: three })))).toContain("Post-mortems");
    expect(failed(preTradeChecks(ctx({ trades: [...three.slice(0, 2), closedOn("2026-11-13", true)] })))).not.toContain("Post-mortems");
    expect(overduePostMortems([closedOn("2026-11-16")], "dry", NOW).length).toBe(0); // only 2 trading days ago
    const sum = summarize([closedOn("2026-11-13", true), closedOn("2026-11-12")], "dry");
    expect(sum.reasons).toEqual({ filled: 1, yes: 1, luck: 0, no: 0 });
    expect(sum.byStage[0].key).toBe("1 Recognition");
  });
  it("dates", () => {
    expect(weekStart("2026-11-22")).toBe("2026-11-16");
    expect(exitByDate("2026-11-18", 10)).toBe("2026-11-30"); // the 28th is a Saturday
  });
});

describe("adopting a position opened outside the app", () => {
  it("skips entry-only checks, blocks on hard ones, records the rest as overrides", () => {
    const r = adoptChecks([
      { name: "Session", ok: false, detail: "closed" },
      { name: "Quote", ok: true, detail: "" },
      { name: "Stop side", ok: false, detail: "stop above price" },
      { name: "Risk", ok: false, detail: "30%" },
      { name: "Gross exposure", ok: false, detail: "80%" },
      { name: "Max open", ok: true, detail: "" },
    ]);
    expect(r.shown.map((c) => c.name)).not.toContain("Session");
    expect(r.hard.map((c) => c.name)).toEqual(["Stop side"]);
    expect(r.overrides.map((c) => c.name)).toEqual(["Risk", "Gross exposure"]);
  });
});

describe("Trend Scout card prefill", () => {
  it("maps loosely named and nested fields", () => {
    const p = cardToPrefill(
      {
        id: 246, symbol: "$sam", side: "Long", stop_price: "210.50", price_target: 260, holding_period: "3 weeks",
        summary: "Margins are turning.", what_proves_it_wrong: "Volumes keep falling",
        variant_perception: { market: "Beer is dead", mine: "Mix shift lifts margins", because: "Gross margin +200bp" },
        catalyst: { text: "Q4 earnings", date: "Feb 2027" }, stage: "Recognition", crowding: "Low", sector_etf: "xlp",
      },
      "246",
    )!;
    expect(p).toMatchObject({
      ticker: "SAM", direction: "long", stop: "210.5", target: "260", days: "21", thesis: "Margins are turning.",
      invalidation: "Volumes keep falling", ideaNotes: "Market believes: Beer is dead · I believe: Mix shift lifts margins", becauseData: "Gross margin +200bp",
      catalyst: "Q4 earnings", catalystDate: "Feb 2027", stage: "1", crowding: "low", benchmark: "XLP",
    });
  });
  it("needs a ticker; leaves unknown fields empty", () => {
    expect(cardToPrefill({ id: 1, thesis: "x" }, "1")).toBeNull();
    expect(cardToPrefill({ ticker: "AAPL" }, "2")).toMatchObject({ ticker: "AAPL", direction: "", stop: "", stage: "" });
  });
});

describe("20% stop suggestion", () => {
  it("is 20% on the losing side, 4 decimals under $1", () => {
    expect(suggestedStop(200, true)).toBe(160);
    expect(suggestedStop(200, false)).toBe(240);
    expect(suggestedStop(0.3562, true)).toBe(0.285);
  });
  it("reads a time frame from the thesis when the card has none", () => {
    expect(cardToPrefill({ ticker: "ELBM", thesis: "Lifts the stock within 90 days." }, "334")!.days).toBe("90");
  });
});

describe("stop entry", () => {
  it("needs an entry price and sends a STOP order with the bracket", () => {
    expect(parseIdea({ ...idea, entryType: "stop" }).errors).toContain("Entry price is required for a stop entry");
    const i = parseIdea({ ...idea, entryType: "stop", limitPrice: 210 }).idea!;
    const o = bracketOrder(i, 1, "NORMAL");
    expect(o).toMatchObject({ orderType: "STOP", stopPrice: "210.00", orderStrategyType: "TRIGGER", duration: "GOOD_TILL_CANCEL" });
    expect(bracketOrder(parseIdea({ ...idea }).idea!, 1, "NORMAL").duration).toBe("DAY"); // market entry
    expect("price" in o).toBe(false);
  });
});

describe("no time frame", () => {
  it("is optional and means no time exit", () => {
    const { days: _d, ...noDays } = idea;
    void _d;
    expect(parseIdea(noDays).errors).toEqual([]);
    expect(parseIdea(noDays).idea!.days).toBeNull();
  });
});

describe("account-based order sizing", () => {
  const t0 = Date.parse("2026-11-23T15:00:00Z");
  it("switches on at once for dry run, 24 hours later for live", () => {
    const r = changeSettings(null, { sizeByRisk: true }, t0);
    const on = effectiveSettings(r.next, t0);
    expect(on.sizeByRisk).toBe(true);
    expect(riskSizingActive(on, "dry", t0)).toBe(true);
    expect(riskSizingActive(on, "live", t0 + 23 * 3600_000)).toBe(false);
    expect(riskSizingActive(on, "live", t0 + 24 * 3600_000)).toBe(true);
    // The timestamp can't be backdated from the request.
    expect(effectiveSettings(changeSettings(r.next, { sizeByRiskAt: 1 }, t0).next, t0).sizeByRiskAt).toBe(t0);
  });
  it("uses the risk-based size (starter when an add is planned), else the fixed shares", () => {
    const on = { ...DEFAULT_SETTINGS, sizeByRisk: true, sizeByRiskAt: t0 };
    expect(orderShares(on, "dry", 300, false, t0)).toBe(300);
    expect(orderShares(on, "dry", 300, true, t0)).toBe(100);
    expect(orderShares(on, "live", 300, false, t0)).toBe(1);
    expect(orderShares(DEFAULT_SETTINGS, "dry", 300, false, t0)).toBe(1);
  });
});

describe("per-trade position cap (confidence slider)", () => {
  it("uses the trade's own % but never more than the setting", () => {
    expect(tradeCapPct({ maxPositionPct: 5 }, 2)).toBe(2);
    expect(tradeCapPct({ maxPositionPct: 5 }, 9)).toBe(5);
    expect(tradeCapPct({ maxPositionPct: 5 }, null)).toBe(5);
    // 100k account, entry 200, stop 190: risk sizing wants 100 sh ($20k); a 2% cap allows $2k = 10 sh.
    expect(shadowSize(100_000, { riskPct: 1, maxPositionPct: tradeCapPct({ maxPositionPct: 15 }, 2) }, 200, 190).shares).toBe(10);
    expect(parseIdea({ ...idea, positionPct: 2 }).idea!.positionPct).toBe(2);
    expect(parseIdea({ ...idea, positionPct: -1 }).errors.join(" ")).toMatch(/Position size/);
  });
});

describe("entry-form defaults (position size and stop distance)", () => {
  const s = { defaultPositionPct: 1, defaultStopPct: 8, maxPositionPct: 5 };
  it("prefills a missing stop the default distance from the entry: below for a long, above for a short", () => {
    expect(ideaPrefill(s, { long: true, entryRef: 100 })).toEqual({ positionPct: 1, stop: 92, stopIsDefault: true });
    expect(ideaPrefill(s, { long: false, entryRef: 100 })).toEqual({ positionPct: 1, stop: 108, stopIsDefault: true });
    expect(ideaPrefill(s, { long: true, entryRef: 37.37 }).stop).toBe(34.38); // rounded to cents
    expect(ideaPrefill(s, { long: true, entryRef: null })).toEqual({ positionPct: 1, stop: null, stopIsDefault: false });
  });
  it("never overwrites a stop that came with the idea", () => {
    expect(ideaPrefill(s, { long: true, entryRef: 100, stop: 80 })).toMatchObject({ stop: 80, stopIsDefault: false });
    expect(ideaPrefill(s, { long: false, entryRef: 100, stop: "121.5" })).toMatchObject({ stop: 121.5, stopIsDefault: false });
  });
  it("starts the position size at the default, keeps a chosen size, and caps both at the max position", () => {
    expect(ideaPrefill(s, { long: true, entryRef: 100 }).positionPct).toBe(1);
    expect(ideaPrefill(s, { long: true, entryRef: 100, positionPct: 3 }).positionPct).toBe(3);
    expect(ideaPrefill(s, { long: true, entryRef: 100, positionPct: 9 }).positionPct).toBe(5);
    expect(ideaPrefill({ ...s, defaultPositionPct: 4, maxPositionPct: 2 }, { long: true, entryRef: 100 }).positionPct).toBe(2);
  });
  it("defaults to a 1% position and a 20% stop, and rejects values outside the allowed ranges", () => {
    expect(DEFAULT_SETTINGS).toMatchObject({ defaultPositionPct: 1, defaultStopPct: 20 });
    const bad = (patch: Record<string, number>) => changeSettings(null, patch, NOW).errors.length;
    expect(bad({ defaultPositionPct: 0.05 })).toBe(1);
    expect(bad({ defaultPositionPct: 16 })).toBe(1); // above the max position (15 by default)
    expect(bad({ defaultPositionPct: 15 })).toBe(0);
    expect(bad({ defaultStopPct: 0.4 })).toBe(1);
    expect(bad({ defaultStopPct: 26 })).toBe(1);
    expect(bad({ defaultStopPct: 0.5 })).toBe(0);
    // Lowering the max in the same save lowers the ceiling; raising it (dry run) raises it.
    expect(bad({ maxPositionPct: 5, defaultPositionPct: 6 })).toBe(1);
    expect(bad({ maxPositionPct: 30, defaultPositionPct: 20 })).toBe(0);
  });
  it("treats a raise of either as a limit raise: at once in dry run, 24 hours later when live, and it delays going live", () => {
    const dry = changeSettings(null, { defaultPositionPct: 2, defaultStopPct: 25 }, NOW);
    expect(effectiveSettings(dry.next, NOW)).toMatchObject({ defaultPositionPct: 2, defaultStopPct: 25, loosenedAt: NOW });
    expect(changeSettings(dry.next, { dryRun: false }, NOW + 3600_000).errors.join(" ")).toMatch(/live is available from/);
    const live = { values: { ...DEFAULT_SETTINGS, dryRun: false }, pending: [] };
    const r = changeSettings(live, { defaultPositionPct: 2, defaultStopPct: 10 }, NOW);
    expect(r.delayed).toEqual(["defaultPositionPct 1 → 2"]);
    expect(r.applied).toEqual(["defaultStopPct 20 → 10"]); // lowering applies now
    expect(effectiveSettings(r.next, NOW)).toMatchObject({ defaultPositionPct: 1, defaultStopPct: 10 });
    expect(effectiveSettings(r.next, NOW + 24 * 3600_000).defaultPositionPct).toBe(2);
  });
  it("needs a position size on the idea, within range", () => {
    expect(parseIdea({ ...idea, positionPct: 0.05 }).errors.join(" ")).toMatch(/Position size/);
    expect(parseIdea({ ...idea, positionPct: 0.1 }).errors).toEqual([]);
  });
});

describe("dry run without stops", () => {
  const NOWX = Date.parse("2026-12-03T15:00:00Z");
  const base = trade({});
  it("takes an idea with no stop in dry run, sizes it by the position cap alone, and blocks it live", () => {
    const noStop = parseIdea({ ...idea, stop: "" }).idea!;
    expect(noStop.stop).toBe(0);
    expect(parseIdea({ ...idea, stop: "abc" }).errors.join(" ")).toMatch(/Stop must be a price/);
    const dry = preTradeChecks(ctx({ idea: noStop }));
    expect(dry.find((c) => c.name === "Stop")).toMatchObject({ ok: true });
    expect(failed(dry)).not.toContain("Stop side");
    const live = preTradeChecks(ctx({ idea: noStop, settings: { ...DEFAULT_SETTINGS, dryRun: false } }));
    expect(failed(live)).toContain("Stop");
    // $100k, 5% cap, entry 200 → 25 shares, nothing at risk to a stop.
    expect(shadowSize(100_000, { riskPct: 1, maxPositionPct: 5 }, 200, 0)).toMatchObject({ shares: 25, risk: 0, riskPct: 0 });
  });
  it("removes stops from open dry ideas and reopens dry ideas that were stopped out; live ones are left alone", () => {
    const open = { ...base, id: "o", ticker: "OPEN", mode: "dry", status: "open", stop: 190 } as Trade;
    const stopped = {
      ...base, id: "s", ticker: "STOP", mode: "dry", status: "closed", stop: 190, initialStop: 190, exitReason: "stop", exitPrice: 190, exitTime: NOWX - 86_400_000,
      pl: -10, shadowPl: -500, r: -1, postMortem: { thesisRight: "no" },
    } as unknown as Trade;
    const target = { ...stopped, id: "t", ticker: "TGT", exitReason: "target" } as Trade;
    const live = { ...open, id: "l", ticker: "LIVE", mode: "live" } as Trade;
    const r = removeDryStops([open, stopped, target, live], NOWX);
    expect(r.unstopped).toEqual(["OPEN"]);
    expect(r.reopened).toEqual(["STOP"]);
    expect(r.changed.map((t) => t.id)).toEqual(["o", "s"]);
    const re = r.changed[1];
    expect(re).toMatchObject({ status: "open", stop: 0, initialStop: 190, exitPrice: null, exitReason: null, pl: null, shadowPl: null, r: null, postMortem: null });
    expect(re.notes.at(-1)).toMatch(/Reopened: it had been stopped out at 190/);
    expect(r.changed[0]).toMatchObject({ stop: 0, status: "open" });
    // Closing a reopened idea later still scores R against the original stop.
    const done = closeOut({ ...re, plannedRisk: 500 }, 210, NOWX, "manual", {});
    expect(done.r).toBe(Number(((done.shadowPl ?? 0) / 500).toFixed(2)));
  });
});

describe("dry run holds every pick", () => {
  const NOWX = Date.parse("2026-12-03T15:00:00Z");
  const base = trade({});
  it("reopens closed dry ideas of any kind, folds partial exits back, and leaves live ones alone", () => {
    const manual = { ...base, id: "m", ticker: "MAN", mode: "dry", status: "closed", exitReason: "manual", exitPrice: 210, exitTime: NOWX - 3600_000, pl: 10, shadowPl: 4943, r: 0.5 } as Trade;
    const parent = { ...base, id: "p", ticker: "PAR", mode: "dry", status: "open", shares: 750, shadowShares: 750, plannedRisk: 7500, stop: 0 } as Trade;
    const slice = { ...parent, id: "q", partialOf: "p", status: "closed", exitReason: "manual", exitPrice: 55, shares: 250, shadowShares: 250, plannedRisk: 2500 } as Trade;
    const live = { ...manual, id: "l", ticker: "LIVE", mode: "live" } as Trade;
    const r = reopenDryClosed([manual, parent, slice, live], NOWX);
    expect(r.removed).toEqual(["q"]);
    expect(r.reopened).toEqual(["MAN"]);
    const m = r.changed.find((x) => x.id === "m")!;
    expect(m).toMatchObject({ status: "open", exitPrice: null, exitReason: null, pl: null, shadowPl: null, r: null });
    expect(m.notes.at(-1)).toMatch(/Reopened: it had been closed by hand at 210/);
    expect(r.changed.find((x) => x.id === "p")).toMatchObject({ shares: 1000, shadowShares: 1000, plannedRisk: 10000 });
    expect(r.changed.some((x) => x.id === "l")).toBe(false);
  });
});
