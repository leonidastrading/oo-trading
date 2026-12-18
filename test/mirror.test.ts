import { describe, expect, it } from "vitest";
import {
  pairWithHer,
  foldLine,
  type FoldLine,
  DEFAULT_TICKERS,
  parseUniverse,
  strandedLegs,
  proportionalStep,
  pointsCurve,
  legShouldHold,
  orderOutcome,
  herOrdersIn,
  parseHHMM,
  pastCutoff,
  roundTrips,
  oneRecordPerOrder,
  absorbHerFills,
  keptHerFills,
  noSkip,
  toggleHerSkip,
  diffPositions,
  emptyLegs,
  legSymbol,
  legTarget,
  oldPairTarget,
  herOrderFor,
  dayTrades,
  limitPrice,
  marketSession,
  mirrorOrder,
  parseAlpacaPositions,
  projectPositions,
  dollarCurve,
  countEntry,
  guardReductions,
  entryStart,
  pnlSince,
  addsFor,
  fillDiff,
  fillDays,
  mergeFillDays,
  parseStreamFills,
  looseFillFor,
  wantTakeProfits,
  dayAccounts,
  hopSegments,
  outsideEntryWindow,
  accountDayPl,
  takeProfitOrder,
  tpSame,
  tpSideDropped,
  nearStop,
  type HerOpenOrder,
  type FillDiff,
  type FillDay,
  herSymbolsPnl,
  sellShares,
  sizeBuy,
  type Legs,
  type MirrorTrade,
  type SizingConfig,
} from "../src/lib/mirror/logic";

const legs = (o: Legs = {}): Legs => ({ ...emptyLegs(), ...o });
const U = parseUniverse(DEFAULT_TICKERS);

describe("inverse mirror: diff and legs", () => {
  it("first run records her baseline and trades nothing", () => {
    const r = diffPositions(null, { TQQQ: 100, SQQQ: 0 }, legs(), "invert", U);
    expect(r.intents).toEqual([]);
    expect(r.baselined).toEqual(["TQQQ", "SQQQ"]);
  });
  it("a symbol seen for the first time is a baseline too", () => {
    const r = diffPositions({ TQQQ: 10 }, { TQQQ: 10, SQQQ: 50 }, legs(), "invert", U);
    expect(r.intents).toEqual([]);
    expect(r.baselined).toEqual(["SQQQ"]);
  });
  it("an unchanged position does nothing", () => {
    expect(diffPositions({ TQQQ: 10, SQQQ: -5 }, { TQQQ: 10, SQQQ: -5 }, legs({ "TQQQ+": 3 }), "invert", U).intents).toEqual([]);
  });
  it("her long grows: SELL_SHORT the same ETF on leg X+", () => {
    const [i] = diffPositions({ TQQQ: 0, SQQQ: 0 }, { TQQQ: 40, SQQQ: 0 }, legs(), "invert", U).intents;
    expect(i).toMatchObject({ leg: "TQQQ+", side: "SELL_SHORT", short: true, symbol: "TQQQ", shares: null, herShares: 40 });
    const [j] = diffPositions({ TQQQ: 0, SQQQ: 5 }, { TQQQ: 0, SQQQ: 8 }, legs(), "invert", U).intents;
    expect(j).toMatchObject({ leg: "SQQQ+", side: "SELL_SHORT", symbol: "SQQQ", herShares: 3 });
  });
  it("her long shrinks: BUY_TO_COVER the same fraction of the leg (rounded)", () => {
    const [i] = diffPositions({ TQQQ: 100, SQQQ: 0 }, { TQQQ: 75, SQQQ: 0 }, legs({ "TQQQ+": 10 }), "invert", U).intents;
    expect(i).toMatchObject({ leg: "TQQQ+", side: "BUY_TO_COVER", symbol: "TQQQ", shares: 3 }); // round(10 × 25/100) = 3
  });
  it("her long goes to zero: cover every share of the leg", () => {
    const [i] = diffPositions({ TQQQ: 100, SQQQ: 0 }, { TQQQ: 0, SQQQ: 0 }, legs({ "TQQQ+": 7 }), "invert", U).intents;
    expect(i).toMatchObject({ side: "BUY_TO_COVER", symbol: "TQQQ", shares: 7 });
  });
  it("her short grows: BUY the same ETF on leg X-", () => {
    const [i] = diffPositions({ TQQQ: 0, SQQQ: 0 }, { TQQQ: -30, SQQQ: 0 }, legs(), "invert", U).intents;
    expect(i).toMatchObject({ leg: "TQQQ-", side: "BUY", symbol: "TQQQ", herShares: 30 });
  });
  it("her short is covered: SELL the fraction, all of it when fully covered", () => {
    const [part] = diffPositions({ TQQQ: -40, SQQQ: 0 }, { TQQQ: -10, SQQQ: 0 }, legs({ "TQQQ-": 8 }), "invert", U).intents;
    expect(part).toMatchObject({ leg: "TQQQ-", side: "SELL", symbol: "TQQQ", shares: 6 }); // round(8 × 30/40)
    const [all] = diffPositions({ TQQQ: -40, SQQQ: 0 }, { TQQQ: 0, SQQQ: 0 }, legs({ "TQQQ-": 8 }), "invert", U).intents;
    expect(all).toMatchObject({ side: "SELL", symbol: "TQQQ", shares: 8 });
  });
  it("a long-to-short flip closes one leg and opens the other, sell first", () => {
    const r = diffPositions({ TQQQ: 50, SQQQ: 0 }, { TQQQ: -20, SQQQ: 0 }, legs({ "TQQQ+": 4 }), "invert", U);
    expect(r.intents.map((i) => [i.leg, i.side, i.symbol, i.shares])).toEqual([
      ["TQQQ+", "BUY_TO_COVER", "TQQQ", 4],
      ["TQQQ-", "BUY", "TQQQ", null],
    ]);
  });
  it("selling when the leg holds nothing is a note, not an order", () => {
    const r = diffPositions({ TQQQ: 50, SQQQ: 0 }, { TQQQ: 20, SQQQ: 0 }, legs(), "invert", U);
    expect(r.intents).toEqual([]);
    expect(r.notes[0]).toMatch(/leg TQQQ\+ holds 0 sh/);
  });
  it("sell fraction rule", () => {
    expect(sellShares(10, 100, 75)).toBe(3);
    expect(sellShares(1, 100, 90)).toBe(0); // rounds to 0
    expect(sellShares(5, 100, 0)).toBe(5);
    expect(sellShares(0, 100, 0)).toBe(0);
  });
});

describe("inverse mirror: sizing and caps", () => {
  const c: SizingConfig = { mode: "shares", shares: 1, ratio: 1, multiplier: 1, fixedDollars: 500, maxOrderDollars: 1000, maxPositionDollars: 5000 };
  it("shares mode buys the set number", () => {
    expect(sizeBuy(c, 50, 40, null, 0).shares).toBe(1);
    expect(sizeBuy({ ...c, shares: 3 }, 50, 40, null, 0).shares).toBe(3);
  });
  it("match mode sizes her dollars × ratio at my ask", () => {
    // she added 10 sh at $80 = $800, ratio 0.5 → $400 / $33 ask → 12 sh
    expect(sizeBuy({ ...c, mode: "match", ratio: 0.5 }, 33, 10, 80, 0).shares).toBe(12);
    expect(sizeBuy({ ...c, mode: "match" }, 33, 10, null, 0)).toMatchObject({ shares: 0, why: expect.stringMatching(/no fill price/) });
  });
  it("fixed dollars", () => {
    expect(sizeBuy({ ...c, mode: "fixed_dollars", fixedDollars: 250 }, 60, 1, null, 0).shares).toBe(4);
  });
  it("caps: per order, per ETF, and rounding to 0 skips", () => {
    expect(sizeBuy({ ...c, mode: "fixed_dollars", fixedDollars: 5000 }, 100, 1, null, 0)).toMatchObject({ shares: 10, why: expect.stringMatching(/per order/) });
    expect(sizeBuy({ ...c, shares: 10 }, 100, 1, null, 45)).toMatchObject({ shares: 5, why: expect.stringMatching(/per ETF/) });
    expect(sizeBuy({ ...c, shares: 10 }, 100, 1, null, 50).shares).toBe(0);
    expect(sizeBuy({ ...c, mode: "fixed_dollars", fixedDollars: 40 }, 100, 1, null, 0)).toMatchObject({ shares: 0, why: expect.stringMatching(/rounds to 0/) });
  });
});

describe("inverse mirror: market hours and orders", () => {
  const et = (d: string, hm: string) => Date.parse(`${d}T${hm}:00-05:00`); // December: EST
  it("regular, extended and closed sessions in New York time", () => {
    expect(marketSession(et("2026-12-07", "09:30"))).toBe("regular");
    expect(marketSession(et("2026-12-07", "15:59"))).toBe("regular");
    expect(marketSession(et("2026-12-07", "16:00"))).toBe("extended");
    expect(marketSession(et("2026-12-07", "07:00"))).toBe("extended");
    expect(marketSession(et("2026-12-07", "06:59"))).toBe("closed");
    expect(marketSession(et("2026-12-07", "20:00"))).toBe("closed");
    expect(marketSession(et("2026-12-05", "11:00"))).toBe("closed"); // Saturday
    expect(marketSession(et("2026-12-25", "11:00"))).toBe("closed"); // Christmas
  });
  it("limit prices and order bodies", () => {
    expect(limitPrice("BUY", 49.9, 50, 0.5)).toBe(50.25);
    expect(limitPrice("SELL", 50, 50.1, 0.5)).toBe(49.75);
    expect(limitPrice("BUY", 79.9, 80)).toBe(80.16); // default 0.2%
    expect(limitPrice("SELL", 80, 80.1, 0.1)).toBe(79.92);
    expect(mirrorOrder("BUY", "SQQQ", 3, "regular", 10, 10.01)).toMatchObject({ orderType: "MARKET", session: "NORMAL", duration: "DAY", orderStrategyType: "SINGLE" });
    expect(mirrorOrder("SELL", "TQQQ", 2, "extended", 80, 80.2, 0.5)).toMatchObject({ orderType: "LIMIT", session: "SEAMLESS", price: "79.60" });
  });
  it("reads Alpaca positions (string qty, negative short, missing = 0)", () => {
    expect(parseAlpacaPositions([{ symbol: "TQQQ", qty: "-12", side: "short" }, { symbol: "AAPL", qty: "5" }], ["TQQQ", "SQQQ"])).toEqual({ TQQQ: -12, SQQQ: 0 });
  });
});

describe("copy direction", () => {
  it("her long X → buy X; her short X → short X (always her ticker)", () => {
    expect(legTarget("TQQQ+", "copy", U)).toEqual({ symbol: "TQQQ", short: false });
    expect(legTarget("TQQQ-", "copy", U)).toEqual({ symbol: "TQQQ", short: true });
    expect(legTarget("SQQQ+", "invert", U)).toEqual({ symbol: "SQQQ", short: true });
    expect(legTarget("SQQQ-", "invert", U)).toEqual({ symbol: "SQQQ", short: false });
    expect(legSymbol("TQQQ+", "invert", U)).toBe("TQQQ");
    const [buy] = diffPositions({ TQQQ: 0, SQQQ: 0 }, { TQQQ: 40, SQQQ: 0 }, emptyLegs(), "copy", U).intents;
    expect(buy).toMatchObject({ side: "BUY", symbol: "TQQQ", leg: "TQQQ+" });
    const [sell] = diffPositions({ TQQQ: 40, SQQQ: 0 }, { TQQQ: 20, SQQQ: 0 }, { ...emptyLegs(), "TQQQ+": 6 }, "copy", U).intents;
    expect(sell).toMatchObject({ side: "SELL", symbol: "TQQQ", shares: 3 });
  });
});

describe("multiplier sizing", () => {
  const c: SizingConfig = { mode: "multiplier", shares: 1, ratio: 1, multiplier: 0.5, fixedDollars: 500, maxOrderDollars: 1000, maxPositionDollars: 5000 };
  it("her added shares × multiplier, rounded down, still capped", () => {
    expect(sizeBuy(c, 20, 10, null, 0).shares).toBe(5);
    expect(sizeBuy(c, 20, 1, null, 0).shares).toBe(0);
    expect(sizeBuy({ ...c, multiplier: 3 }, 20, 100, null, 0).shares).toBe(50); // $1000 per order cap
    expect(sizeBuy({ ...c, multiplier: 1.1 }, 20, 10, null, 0).shares).toBe(11);
  });
});

describe("pnlSince", () => {
  const T = (at: number, side: "BUY" | "SELL", shares: number, price: number, symbol: "TQQQ" | "SQQQ" = "SQQQ"): MirrorTrade => ({ at, side, symbol, shares, price, dry: true, leg: "TQQQ+", why: "" });
  it("trades today count from their price; older shares from the previous close", () => {
    expect(pnlSince([T(100, "BUY", 10, 20)], 50, { SQQQ: 21 }, { SQQQ: 19 })).toBe(10);
    expect(pnlSince([T(10, "BUY", 10, 18)], 50, { SQQQ: 21 }, { SQQQ: 19 })).toBe(20);
    // bought 10 @ 20, sold 4 @ 22, 6 left at 21: +8 realized + 6 unrealized
    expect(pnlSince([T(100, "BUY", 10, 20), T(200, "SELL", 4, 22)], 50, { SQQQ: 21 }, { SQQQ: 19 })).toBe(14);
    expect(pnlSince([], 50, { SQQQ: 21 }, {})).toBe(0);
  });
});

describe("fillDiff", () => {
  const base: MirrorTrade = { at: 10_000, side: "BUY", symbol: "TQQQ", shares: 10, price: 80.1, dry: true, leg: "TQQQ+", why: "", herSymbol: "TQQQ", herPrice: 80, herFillAt: 7_500, herNow: 80.1 };
  it("same ETF: exact price difference and delay", () => {
    const d = fillDiff(base);
    expect(d).toMatchObject({ delaySec: 2.5, perShare: 0.1, lagCost: 1, estimated: false });
    expect(fillDiff({ ...base, side: "SELL", price: 79.9 }).lagCost).toBe(1); // sold lower = cost
  });
  it("opposite ETF: estimated from her ETF's move, reversed", () => {
    // her TQQQ up 0.5% after her fill -> my SQQQ about 0.5% cheaper -> the delay helped
    const d = fillDiff({ ...base, symbol: "SQQQ", price: 20, herNow: 80.4 });
    expect(d).toMatchObject({ herMovePct: 0.5, perShare: null, lagCost: -1, estimated: true });
  });
  it("no fill of hers known", () => {
    expect(fillDiff({ ...base, herPrice: null, herFillAt: null })).toMatchObject({ delaySec: null, lagCost: null });
  });
});

describe("herSymbolsPnl", () => {
  it("open shares from the previous close, today's fills from their prices, shorts too", () => {
    // held 10 TQQQ from yesterday (close 78), bought 5 more today @ 79, now 80: 10*2 + 5*1 = 25
    expect(herSymbolsPnl({ TQQQ: 15, SQQQ: 0 }, [{ side: "buy", qty: 5, symbol: "TQQQ", price: 79 }], { TQQQ: 80 }, { TQQQ: 78 })).toBe(25);
    // shorted 10 SQQQ today @ 21, now 20: +10
    expect(herSymbolsPnl({ TQQQ: 0, SQQQ: -10 }, [{ side: "sell_short", qty: 10, symbol: "SQQQ", price: 21 }], { SQQQ: 20 }, { SQQQ: 22 })).toBe(10);
  });
});

describe("authorized tickers", () => {
  it("parses tickers (an old pair as its two tickers), rejects junk", () => {
    const u = parseUniverse(["tqqq/sqqq", " AAPL ", "SOXL/SOXS"]);
    expect(u.symbols).toEqual(["TQQQ", "SQQQ", "AAPL", "SOXL", "SOXS"]);
    expect(u.opposite).toEqual({});
    expect(u.entries).toEqual(["TQQQ", "SQQQ", "AAPL", "SOXL", "SOXS"]);
    expect(() => parseUniverse(["TQQQ", "TQQQ/SQQQ"])).toThrow(/twice/);
    expect(() => parseUniverse(["A/B/C"])).toThrow();
    expect(() => parseUniverse(["$$$"])).toThrow(/valid/);
  });
  it("a single ticker inverts (and copies her shorts) by shorting it", () => {
    const u = parseUniverse(["AAPL"]);
    expect(diffPositions({ AAPL: 0 }, { AAPL: 10 }, {}, "copy", u).intents[0]).toMatchObject({ side: "BUY", open: true, short: false, symbol: "AAPL" });
    expect(diffPositions({ AAPL: 0 }, { AAPL: 10 }, {}, "invert", u).intents[0]).toMatchObject({ side: "SELL_SHORT", open: true, short: true, symbol: "AAPL", leg: "AAPL+" });
    expect(diffPositions({ AAPL: 10 }, { AAPL: 5 }, { "AAPL+": 4 }, "invert", u).intents[0]).toMatchObject({ side: "BUY_TO_COVER", open: false, short: true, shares: 2 });
    expect(diffPositions({ AAPL: 0 }, { AAPL: -10 }, {}, "invert", u).intents[0]).toMatchObject({ side: "BUY", short: false });
    expect(diffPositions({ AAPL: 0 }, { AAPL: -10 }, {}, "copy", u).intents[0]).toMatchObject({ side: "SELL_SHORT", short: true });
    // TQQQ and SQQQ work the same way: her ticker, shorted
    expect(diffPositions({ TQQQ: 0, SQQQ: 0 }, { TQQQ: 10, SQQQ: 0 }, {}, "invert", U).intents[0]).toMatchObject({ side: "SELL_SHORT", symbol: "TQQQ", short: true });
  });
  it("short legs price like buys/sells", () => {
    expect(limitPrice("BUY_TO_COVER", 99.9, 100, 0.2)).toBe(100.2);
    expect(limitPrice("SELL_SHORT", 100, 100.1, 0.2)).toBe(99.8);
    expect(mirrorOrder("SELL_SHORT", "AAPL", 3, "regular", 100, 100.1).orderLegCollection[0]).toMatchObject({ instruction: "SELL_SHORT", quantity: 3 });
  });
  it("only watches authorized symbols", () => {
    const u = parseUniverse(["SOXL/SOXS"]);
    const r = diffPositions({ SOXL: 0, SOXS: 0 }, { SOXL: 5, SOXS: 0, TQQQ: 100 }, {}, "invert", u);
    expect(r.intents.map((i) => i.symbol)).toEqual(["SOXL"]);
  });
});

describe("daily cutoff", () => {
  it("parses HH:MM and compares in ET", () => {
    expect(parseHHMM("15:45")).toBe(945);
    expect(parseHHMM("9:05")).toBe(545);
    expect(parseHHMM("24:00")).toBeNull();
    expect(parseHHMM("3pm")).toBeNull();
    const t = Date.parse("2026-11-20T20:50:00Z"); // 15:50 ET
    expect(pastCutoff(t, "15:45")).toBe(true);
    expect(pastCutoff(t, "15:55")).toBe(false);
    expect(pastCutoff(t, null)).toBe(false);
  });
});

describe("one add per order of hers", () => {
  const f = (id: string, orderId: string, qty: number, side = "buy") => ({ id, orderId, symbol: "TQQQ", side, qty });
  it("pieces of the same order count once", () => {
    let a = addsFor([f("1", "A", 300)], "TQQQ", true, {}, 1);
    expect(a).toMatchObject({ known: true, adds: 1 });
    a = addsFor([f("2", "A", 400), f("3", "A", 340)], "TQQQ", true, a.tracks, 1);
    expect(a.adds).toBe(0);
    a = addsFor([f("4", "B", 10)], "TQQQ", true, a.tracks, 1);
    expect(a.adds).toBe(1);
  });
  it("multiplier sizes from the order's running total, so pieces don't round away", () => {
    let a = addsFor([f("1", "A", 1)], "TQQQ", true, {}, 0.5);
    expect(a.multShares).toBe(0);
    a = addsFor([f("2", "A", 1)], "TQQQ", true, a.tracks, 0.5);
    expect(a.multShares).toBe(1);
    a = addsFor([f("3", "A", 1)], "TQQQ", true, a.tracks, 0.5);
    expect(a.multShares).toBe(0);
    a = addsFor([f("4", "A", 1)], "TQQQ", true, a.tracks, 0.5);
    expect(a.multShares).toBe(1);
  });
  it("only her opening side counts; no fill found = one unknown add", () => {
    expect(addsFor([f("1", "A", 5, "sell")], "TQQQ", true, {}, 1)).toMatchObject({ known: false, adds: 1 });
    expect(addsFor([f("1", "A", 5, "sell_short")], "TQQQ", false, {}, 1)).toMatchObject({ known: true, adds: 1 });
  });
  it("sizeBuy uses adds and multShares", () => {
    const c: SizingConfig = { mode: "shares", shares: 2, ratio: 1, multiplier: 1, fixedDollars: 500, maxOrderDollars: 1000, maxPositionDollars: 5000 };
    expect(sizeBuy(c, 20, 100, null, 0, { adds: 0 }).shares).toBe(0);
    expect(sizeBuy(c, 20, 100, null, 0, { adds: 2 }).shares).toBe(4);
    expect(sizeBuy({ ...c, mode: "multiplier", multiplier: 0.5 }, 20, 1, null, 0, { multShares: 3 }).shares).toBe(3);
  });
});

describe("move to same-ticker trading", () => {
  const pairs = { TQQQ: "SQQQ", SQQQ: "TQQQ" };
  it("short-side legs meant the same thing before (long her ticker); long-side legs held the other ETF", () => {
    expect(oldPairTarget("TQQQ-", "invert", pairs)).toEqual({ symbol: "TQQQ", short: false });
    expect(legTarget("TQQQ-", "invert", U)).toEqual({ symbol: "TQQQ", short: false });
    expect(oldPairTarget("SQQQ+", "invert", pairs)).toEqual({ symbol: "TQQQ", short: false });
    expect(legTarget("SQQQ+", "invert", U)).toEqual({ symbol: "SQQQ", short: true });
  });
});

describe("strandedLegs", () => {
  const U2 = parseUniverse(DEFAULT_TICKERS);
  it("closes a leg left holding shares after she went flat", () => {
    const r = strandedLegs({ TQQQ: 0, SQQQ: 0 }, { "TQQQ+": 1, "TQQQ-": 0, "SQQQ+": 0, "SQQQ-": 0 }, "invert", U2);
    expect(r).toHaveLength(1);
    expect(r[0]).toMatchObject({ leg: "TQQQ+", side: "BUY_TO_COVER", open: false, symbol: "TQQQ", shares: 1 });
  });
  it("leaves legs alone while she still holds that side", () => {
    expect(strandedLegs({ TQQQ: 500, SQQQ: 0 }, { "TQQQ+": 2 }, "invert", U2)).toEqual([]);
  });
  it("closes the long leg when she flipped short", () => {
    const r = strandedLegs({ TQQQ: -100, SQQQ: 0 }, { "TQQQ+": 3 }, "invert", U2);
    expect(r.map((i) => [i.leg, i.shares])).toEqual([["TQQQ+", 3]]);
  });
  it("ignores tickers her account didn't report", () => {
    expect(strandedLegs({}, { "TQQQ+": 1 }, "invert", U2)).toEqual([]);
  });
  it("covers a short for a single ticker", () => {
    const u = parseUniverse(["AAPL"]);
    const r = strandedLegs({ AAPL: 0 }, { "AAPL+": 2 }, "invert", u);
    expect(r[0]).toMatchObject({ side: "BUY_TO_COVER", short: true, symbol: "AAPL", shares: 2 });
  });
});

describe("proportionalStep", () => {
  const T = 1_000_000;
  const e = { order: "A", herLot: 1040, mine: 1 };
  it("opens from flat", () => {
    expect(proportionalStep(0, 1040, 0, undefined, [{ id: "A", at: T }])).toEqual({ kind: "open" });
  });
  it("later pieces of her entry order only grow her lot", () => {
    expect(proportionalStep(300, 1040, 1, { order: "A", herLot: 300, mine: 1 }, [{ id: "A", at: T }])).toEqual({ kind: "grow", herLot: 1040, orders: ["A"] });
  });
  it("adopts the order when the entry fill wasn't reported yet", () => {
    expect(proportionalStep(300, 1040, 1, { order: null, herLot: 300, mine: 1 }, [{ id: "A", at: T }]).kind).toBe("grow");
  });
  it("a second lot of the same size adds one share", () => {
    expect(proportionalStep(1040, 2080, 1, e, [{ id: "B", at: T }])).toEqual({ kind: "trade", delta: 1, target: 2 });
  });
  it("a trim and re-add even out instead of drifting", () => {
    const two = { order: "A", herLot: 1040, mine: 1 };
    expect(proportionalStep(2080, 1820, 2, two, [])).toEqual({ kind: "trade", delta: 0, target: 2 });
    expect(proportionalStep(1820, 2080, 2, two, [{ id: "C", at: T }])).toEqual({ kind: "trade", delta: 0, target: 2 });
  });
  it("halving sells half", () => {
    expect(proportionalStep(2080, 1040, 2, e, [])).toEqual({ kind: "trade", delta: -1, target: 1 });
  });
  it("flat closes everything", () => {
    expect(proportionalStep(2080, 0, 3, e, [])).toEqual({ kind: "trade", delta: -3, target: 0 });
  });
  it("a partly filled second order waits for the next whole share", () => {
    expect(proportionalStep(1040, 1340, 1, e, [{ id: "B", at: T }])).toEqual({ kind: "trade", delta: 0, target: 1 });
    expect(proportionalStep(1340, 2080, 1, e, [{ id: "B", at: T }])).toEqual({ kind: "trade", delta: 1, target: 2 });
  });
  it("two fast clicks count as one entry", () => {
    const fast = { order: "A", herLot: 100, mine: 1, at: T, orders: ["A"] };
    expect(proportionalStep(100, 200, 1, fast, [{ id: "B", at: T + 3000 }])).toEqual({ kind: "grow", herLot: 200, orders: ["A", "B"] });
  });
  it("a later order is a real add", () => {
    const e2 = { order: "A", herLot: 100, mine: 1, at: T, orders: ["A"] };
    expect(proportionalStep(100, 200, 1, e2, [{ id: "B", at: T + 60_000 }])).toEqual({ kind: "trade", delta: 1, target: 2 });
  });
  it("more pieces of a merged order stay in the entry", () => {
    const e3 = { order: "A", herLot: 150, mine: 1, at: T, orders: ["A", "B"] };
    expect(proportionalStep(150, 200, 1, e3, [{ id: "B", at: T + 60_000 }]).kind).toBe("grow");
  });
});

describe("orderOutcome / herOrdersIn", () => {
  it("reads Schwab's order status", () => {
    expect(orderOutcome("FILLED", 2, 2)).toEqual({ done: true, unfilled: 0 });
    expect(orderOutcome("WORKING", 2, 0)).toEqual({ done: false, unfilled: 0 });
    expect(orderOutcome("REJECTED", 2, 0)).toEqual({ done: true, unfilled: 2 });
    expect(orderOutcome("CANCELED", 3, 1)).toEqual({ done: true, unfilled: 2 });
    expect(orderOutcome("EXPIRED", 1, undefined)).toEqual({ done: true, unfilled: 1 });
  });
  it("groups her fills by order with the first fill time", () => {
    const f = [
      { id: "1", orderId: "A", symbol: "SQQQ", side: "buy", qty: 50, at: 2000 },
      { id: "2", orderId: "A", symbol: "SQQQ", side: "buy", qty: 50, at: 1000 },
      { id: "3", orderId: "B", symbol: "SQQQ", side: "sell", qty: 10, at: 1500 },
      { id: "4", orderId: "C", symbol: "TQQQ", side: "buy", qty: 10, at: 1500 },
    ];
    expect(herOrdersIn(f, "SQQQ", true)).toEqual([{ id: "A", at: 1000 }]);
    expect(herOrdersIn(f, "SQQQ", false)).toEqual([{ id: "B", at: 1500 }]);
  });
});


describe("legShouldHold", () => {
  const e = { order: "A", herLot: 1040, mine: 1 };
  it("flat her side means hold nothing", () => {
    expect(legShouldHold("SQQQ+", 0, 2, e, true).target).toBe(0);
    expect(legShouldHold("SQQQ-", 500, 2, e, true).target).toBe(0);
  });
  it("in proportion to her entry", () => {
    expect(legShouldHold("SQQQ+", 2080, 1, e, true).target).toBe(2);
    expect(legShouldHold("SQQQ+", 1820, 2, e, true).target).toBe(2);
  });
  it("opens when she holds a side the mirror doesn't", () => {
    expect(legShouldHold("SQQQ+", 1040, 0, undefined, true).target).toBe("open");
  });
  it("takes an untracked leg as its own entry", () => {
    const r = legShouldHold("SQQQ+", 2080, 3, undefined, true);
    expect(r.target).toBe(3);
    expect(r.bootstrap).toEqual({ order: null, herLot: 2080, mine: 3 });
  });
  it("short side counts her short", () => {
    expect(legShouldHold("TQQQ-", -2080, 1, e, true).target).toBe(2);
  });
  it("no opinion for other sizing modes unless she's flat", () => {
    expect(legShouldHold("SQQQ+", 2080, 1, e, false).target).toBeNull();
    expect(legShouldHold("SQQQ+", 0, 1, e, false).target).toBe(0);
  });
});

describe("scaling out 10 at a time", () => {
  it("proportional ('N shares'): she buys 100, I hold 100, each 10 she sells I sell 10", () => {
    const entry = { order: "A", herLot: 100, mine: 100 };
    let held = 100;
    const sold: number[] = [];
    for (let her = 100; her > 0; her -= 10) {
      const step = proportionalStep(her, her - 10, held, entry, []);
      if (step.kind !== "trade") throw new Error("expected a trade");
      sold.push(-step.delta);
      held += step.delta;
    }
    expect(sold).toEqual([10, 10, 10, 10, 10, 10, 10, 10, 10, 10]);
    expect(held).toBe(0);
  });
  it("× her shares: same fraction of the leg each time", () => {
    let leg = 100;
    const sold: number[] = [];
    for (let her = 100; her > 0; her -= 10) {
      const n = sellShares(leg, her, her - 10);
      sold.push(n);
      leg -= n;
    }
    expect(sold).toEqual([10, 10, 10, 10, 10, 10, 10, 10, 10, 10]);
  });
  it("uneven sizes round to the nearest share and finish at 0", () => {
    const entry = { order: "A", herLot: 100, mine: 7 };
    let held = 7;
    const after: number[] = [];
    for (let her = 100; her > 0; her -= 10) {
      const step = proportionalStep(her, her - 10, held, entry, []);
      if (step.kind === "trade") held += step.delta;
      after.push(held);
    }
    expect(after).toEqual([6, 6, 5, 4, 4, 3, 2, 1, 1, 0]);
  });
});

describe("pointsCurve", () => {
  const f = (at: number, symbol: string, buy: boolean, qty: number, price: number) => ({ at, symbol, buy, qty, price });
  it("her 100 and my 1 collect the same points for the same move", () => {
    const her = pointsCurve([f(1, "X", true, 100, 10), f(2, "X", false, 50, 11), f(3, "X", false, 50, 12)], {}, 4);
    const me = pointsCurve([f(1, "X", true, 1, 10), f(3, "X", false, 1, 11.5)], {}, 4);
    expect(her.at(-1)!.pts).toBe(1.5);
    expect(me.at(-1)!.pts).toBe(1.5);
  });
  it("shorts gain when the price falls", () => {
    expect(pointsCurve([f(1, "X", false, 100, 10), f(2, "X", true, 100, 9)], {}, 3).at(-1)!.pts).toBe(1);
  });
  it("marks an open position with bar closes and the end price", () => {
    const c = pointsCurve([f(1, "X", true, 10, 10)], { X: [{ t: 5, p: 10.5 }] }, 9, { X: 11 });
    expect(c.map((p) => p.pts)).toEqual([0, 0.5, 1]);
  });
  it("adds up trades in different tickers", () => {
    const c = pointsCurve([f(1, "A", true, 1, 10), f(2, "A", false, 1, 11), f(3, "B", false, 5, 20), f(4, "B", true, 5, 19.5)], {}, 5);
    expect(c.at(-1)!.pts).toBe(1.5);
  });
  it("a scale-in counts the trade at its full size", () => {
    // 100 @ 10 + 100 @ 12 (avg 11), out 200 @ 12: P/L 200 over 200 shares = 1 point.
    expect(pointsCurve([f(1, "X", true, 100, 10), f(2, "X", true, 100, 12), f(3, "X", false, 200, 12)], {}, 4).at(-1)!.pts).toBe(1);
  });
});

describe("herOrderFor (slippage against the order she actually placed)", () => {
  const t0 = Date.parse("2026-12-08T15:09:00Z");
  const fills = [
    { at: t0, side: "sell", qty: 44, symbol: "SQQQ", price: 46.09, orderId: "a" },
    { at: t0 + 60_000, side: "buy", qty: 600, symbol: "SQQQ", price: 46.2, orderId: "b" },
    { at: t0 + 61_000, side: "buy", qty: 440, symbol: "SQQQ", price: 46.25, orderId: "b" },
  ];
  it("matches my short sale to her latest buy order, at that order's average price", () => {
    const m = herOrderFor({ at: t0 + 120_000, symbol: "SQQQ", side: "SELL" }, fills, "invert");
    expect(m).toMatchObject({ qty: 1040, at: t0 + 61_000 });
    expect(m!.price).toBeCloseTo((600 * 46.2 + 440 * 46.25) / 1040, 4);
  });
  it("matches my cover to her sale, not to a later buy", () => {
    expect(herOrderFor({ at: t0 + 4000, symbol: "SQQQ", side: "BUY" }, fills, "invert")).toMatchObject({ price: 46.09, qty: 44 });
  });
  it("copy matches the same side; nothing before my trade means no match", () => {
    expect(herOrderFor({ at: t0 + 120_000, symbol: "SQQQ", side: "BUY" }, fills, "copy")!.qty).toBe(1040);
    expect(herOrderFor({ at: t0 - 60_000, symbol: "SQQQ", side: "SELL" }, fills, "invert")).toBeNull();
  });
});

describe("dayTrades (her round trips today)", () => {
  const f = (at: number, qty: number, price: number) => ({ at, qty, price });
  it("counts flat → flat round trips, partial exits included, and wins", () => {
    const r = dayTrades([f(1, 1040, 10), f(2, -500, 10.1), f(3, -540, 10.05), f(4, 200, 20), f(5, -200, 19.9)], 0);
    expect(r).toEqual({ trades: 2, wins: 1, open: false });
  });
  it("a flip closes one trade and opens the next; shorts win when covered lower", () => {
    const r = dayTrades([f(1, 100, 10), f(2, -300, 11), f(3, 200, 10.5)], 0);
    expect(r).toEqual({ trades: 2, wins: 2, open: false });
  });
  it("a position held at the open isn't counted until she's flat; an open one is flagged", () => {
    expect(dayTrades([f(1, -100, 10), f(2, 50, 10)], 100)).toEqual({ trades: 0, wins: 0, open: true });
    expect(dayTrades([], 100)).toEqual({ trades: 0, wins: 0, open: false });
  });
});

describe("projectPositions", () => {
  const o = (side: string, qty: number, filled: number, symbol = "TQQQ") => ({ id: "x", symbol, side, qty, filled });
  it("counts an order in full from its first fill", () => {
    // She holds 30 of a 1,040-share buy: the mirror follows 1,040 at once.
    expect(projectPositions({ TQQQ: 30, SQQQ: 0 }, [o("buy", 1040, 30)], ["TQQQ", "SQQQ"]).positions).toEqual({ TQQQ: 1040, SQQQ: 0 });
  });
  it("a closing order flattens her on its first piece", () => {
    expect(projectPositions({ TQQQ: 1000 }, [o("sell", 1040, 40)], ["TQQQ"]).positions).toEqual({ TQQQ: 0 });
    expect(projectPositions({ SQQQ: -500 }, [o("buy", 520, 20, "SQQQ")], ["SQQQ"]).positions).toEqual({ SQQQ: 0 });
  });
  it("ignores resting orders, done orders and other tickers", () => {
    const r = projectPositions({ TQQQ: 100 }, [o("sell", 100, 0), o("buy", 50, 50), o("buy", 10, 5, "AAPL")], ["TQQQ"]);
    expect(r.positions).toEqual({ TQQQ: 100 });
    expect(r.filling).toEqual([]);
  });
});

describe("dollarCurve", () => {
  const bars = { SQQQ: [{ t: 60, p: 44.9 }, { t: 120, p: 44.8 }, { t: 180, p: 44.7 }] };
  it("marks fills at minute closes: a short that gains only rises", () => {
    const c = dollarCurve([{ at: 50, symbol: "SQQQ", buy: false, qty: 100, price: 44.95 }, { at: 150, symbol: "SQQQ", buy: true, qty: 100, price: 44.8 }], bars, 200, { SQQQ: 44.7 });
    expect(c.map((p) => p.pl)).toEqual([0, 5, 15, 15, 15, 15]);
  });
  it("shares held at the open count from the previous close", () => {
    const c = dollarCurve([], bars, 200, {}, { SQQQ: 10 }, { SQQQ: 45 }, 0);
    expect(c.map((p) => p.pl)).toEqual([-1, -2, -3, -3]);
  });
});

describe("countEntry", () => {
  const f = (id: string, orderId: string, qty: number, at: number, side = "buy") => ({ id, orderId, symbol: "TQQQ", side, qty, at });
  it("an entry recorded mid-fill (125 of 1,000) counts the whole order", () => {
    const e = { order: "A", orders: ["A"], herLot: 125, mine: 100, at: 1000, lot: {} };
    const n = countEntry(e, [f("1", "A", 125, 1000), f("2", "A", 500, 1500), f("3", "A", 375, 2000)], "TQQQ", true);
    expect(n.herLot).toBe(1000);
    // Passing the same fills again changes nothing.
    expect(countEntry(n, [f("2", "A", 500, 1500)], "TQQQ", true).herLot).toBe(1000);
  });
  it("adds what an entry order still has to fill; a later separate order isn't the entry", () => {
    const e = { order: "A", orders: ["A"], herLot: 30, mine: 100, at: 1000, lot: {} };
    const n = countEntry(e, [f("1", "A", 30, 1000), f("9", "B", 500, 60_000)], "TQQQ", true, [{ id: "A", symbol: "TQQQ", side: "buy", qty: 1040, filled: 30 }]);
    expect(n.herLot).toBe(1040);
  });
  it("an entry with no order ids finds its fills by time", () => {
    const e = { order: null, herLot: 125, mine: 100, at: 1000 };
    expect(countEntry(e, [f("1", "A", 125, 1000), f("2", "A", 875, 3000), f("0", "Z", 50, -100_000)], "TQQQ", true).herLot).toBe(1000);
  });
});

describe("countEntry: her flips aren't double-counted", () => {
  const f = (id: string, qty: number, at: number, side: string) => ({ id, orderId: `o${id}`, symbol: "TQQQ", side, qty, at });
  it("sell 1 to close a long, then sell 1 to open a short a second later: her short entry is 1", () => {
    const e = { order: null, herLot: 1, mine: 100, at: 10_000 };
    // Her short is 1 now; both sales are within the entry window.
    const n = countEntry(e, [f("1", 1, 9_500, "sell"), f("2", 1, 10_000, "sell")], "TQQQ", false, [], -1);
    expect(n.herLot).toBe(1);
  });
  it("one order of 2 that flips long 1 to short 1 counts 1 for the short", () => {
    const e = { order: null, herLot: 1, mine: 100, at: 10_000 };
    expect(countEntry(e, [f("1", 2, 10_000, "sell")], "TQQQ", false, [], -1).herLot).toBe(1);
  });
  it("her cover fill shows up while her position already reads long 1 (her buy's fill not reported yet): entry stays 1", () => {
    const e = { order: "o1", orders: ["o1"], herLot: 1, mine: 100, at: 10_000, lot: {} };
    // Only the cover (buy 1, order o1) is reported; her position already shows the new long 1.
    const n = countEntry(e, [f("1", 1, 10_000, "buy"), f("2", 1, 10_500, "buy")], "TQQQ", true, [], 1);
    expect(n.herLot).toBe(1);
  });
  it("a real add on the same side still counts", () => {
    const e = { order: null, herLot: 1, mine: 100, at: 10_000 };
    expect(countEntry(e, [f("1", 1, 10_000, "buy"), f("2", 1, 12_000, "buy")], "TQQQ", true, [], 2).herLot).toBe(2);
  });
});

describe("entryStart", () => {
  const f = (qty: number, at: number, side: string) => ({ id: String(at), orderId: null, symbol: "TQQQ", side, qty, at });
  it("finds her last move from flat on that side", () => {
    expect(entryStart([f(500, 1, "buy"), f(500, 2, "sell"), f(125, 3, "buy"), f(875, 4, "buy")], "TQQQ", true, 1000)).toBe(3);
    expect(entryStart([f(100, 5, "buy")], "TQQQ", true, 600)).toBe(null);
  });
});

describe("addsFor with her order still filling", () => {
  it("0.1x sizes her whole order on its first piece, later pieces add nothing", () => {
    const f = (id: string, qty: number) => ({ id, orderId: "A", symbol: "TQQQ", side: "buy", qty, at: 1 });
    const open = [{ id: "A", symbol: "TQQQ", side: "buy", qty: 1000, filled: 30 }];
    const a = addsFor([f("1", 30)], "TQQQ", true, {}, 0.1, open);
    expect(a.multShares).toBe(100);
    expect(addsFor([f("2", 970)], "TQQQ", true, a.tracks, 0.1).multShares).toBe(0);
  });
});

describe("guardReductions", () => {
  const syms = ["TQQQ"];
  it("holds a smaller reading with no sale of hers behind it, then accepts it after the grace time", () => {
    const g = guardReductions({ TQQQ: 1000 }, { TQQQ: 994 }, syms, () => false, {}, 1000);
    expect(g.accepted.TQQQ).toBe(1000);
    expect(guardReductions({ TQQQ: 1000 }, { TQQQ: 994 }, syms, () => false, g.since, 70_000).accepted.TQQQ).toBe(994);
  });
  it("accepts a smaller reading when she sold, and any larger one", () => {
    expect(guardReductions({ TQQQ: 1000 }, { TQQQ: 0 }, syms, (_s, side) => side === "sell", {}, 1).accepted.TQQQ).toBe(0);
    expect(guardReductions({ TQQQ: 1000 }, { TQQQ: 1040 }, syms, () => false, {}, 1).accepted.TQQQ).toBe(1040);
    // A short shrinks through her buys.
    expect(guardReductions({ TQQQ: -500 }, { TQQQ: -400 }, syms, (_s, side) => side === "sell", {}, 1).accepted.TQQQ).toBe(-500);
  });
});

describe("her shares × N is a fixed target", () => {
  it("1,000 at 0.1 is 100 whatever I hold; flat is 0", () => {
    expect(legShouldHold("SQQQ+", 1000, 161, undefined, false, 0.1).target).toBe(100);
    expect(legShouldHold("SQQQ+", 1040, 0, undefined, false, 0.1).target).toBe(104);
    expect(legShouldHold("SQQQ+", 0, 50, undefined, false, 0.1).target).toBe(0);
  });
});

describe("looseFillFor (an OCO's fill under its child order)", () => {
  const t = { at: 1_000_000, side: "BUY" as const, symbol: "TQQQ", shares: 100 };
  it("the one fill of the same ticker, direction and size within 15 s", () => {
    expect(looseFillFor(t, [{ id: "c", time: 1_004_000, symbol: "TQQQ", qty: 100 }, { id: "x", time: 1_004_000, symbol: "TQQQ", qty: -100 }])).toBe("c");
  });
  it("none when too late, another size, or two fit", () => {
    expect(looseFillFor(t, [{ id: "c", time: 1_020_000, symbol: "TQQQ", qty: 100 }])).toBeNull();
    expect(looseFillFor(t, [{ id: "c", time: 1_000_000, symbol: "TQQQ", qty: 60 }])).toBeNull();
    expect(looseFillFor(t, [{ id: "a", time: 1_000_000, symbol: "TQQQ", qty: 100 }, { id: "b", time: 1_001_000, symbol: "TQQQ", qty: 100 }])).toBeNull();
  });
});

describe("parseStreamFills (the listener's fills)", () => {
  const now = 1_800_000_000_000;
  const ok = { symbol: "tqqq", side: "SELL", qty: 1, price: 44.23, at: now - 800 };
  it("keeps well-formed fills in the authorized symbols", () => {
    expect(parseStreamFills({ fills: [ok] }, ["TQQQ"], now)).toEqual([{ symbol: "TQQQ", side: "sell", qty: 1, price: 44.23, at: now - 800 }]);
  });
  it("ignores other symbols, odd sides, bad numbers, old fills and junk", () => {
    const bad = [{ ...ok, symbol: "AAPL" }, { ...ok, side: "sell_short" }, { ...ok, qty: 0 }, { ...ok, price: "x" }, { ...ok, at: now - 11 * 60_000 }, null, "x"];
    expect(parseStreamFills({ fills: bad }, ["TQQQ"], now)).toEqual([]);
    expect(parseStreamFills(null, ["TQQQ"], now)).toEqual([]);
    expect(parseStreamFills({ fills: "no" }, ["TQQQ"], now)).toEqual([]);
    expect(parseStreamFills({ fills: Array(50).fill(ok) }, ["TQQQ"], now)).toHaveLength(20);
  });
});

describe("mergeFillDays", () => {
  it("drops an unmatched-only row beside a real row that day", () => {
    const base = { date: "2026-12-14", dry: false, shares: 100, matchedShares: 0, slippage: 0, centsPerShare: null, worst: null, avgDelaySec: null, maxDelaySec: null, estimated: false, v: 2 } as const;
    const rows = mergeFillDays([], [{ ...base, account: "Paper", trades: 1, matched: 0 }, { ...base, account: "Paper …ZZF4", trades: 91, matched: 91 }]);
    expect(rows.map((r) => r.account)).toEqual(["Paper …ZZF4"]);
  });
  const row = (o: Partial<FillDay>): FillDay => ({ date: "2026-12-15", account: "Paper …ZZF4", dry: false, trades: 10, shares: 1000, matched: 10, matchedShares: 1000, slippage: 0, centsPerShare: 0, worst: null, avgDelaySec: null, maxDelaySec: null, estimated: false, v: 2, ...o });
  it("the saved exact row wins even when the trade log has more trades that day", () => {
    const log = row({ trades: 11, slippage: 149, centsPerShare: 21.29, worst: 80, maxDelaySec: 280.2 });
    const exact = row({ slippage: -1.35, maxDelaySec: 3 });
    const [d] = mergeFillDays([log], [exact]);
    expect(d.slippage).toBe(-1.35);
    expect(d.maxDelaySec).toBe(3);
  });
  it("a day only the log has is marked estimated; old saved rows lose to the log", () => {
    const [d] = mergeFillDays([row({ slippage: 5 })], []);
    expect(d.estimated).toBe(true);
    const [e] = mergeFillDays([row({ slippage: 5 })], [row({ slippage: 9, v: undefined })]);
    expect(e.slippage).toBe(5);
    const [f] = mergeFillDays([], [row({ date: "2026-12-01", slippage: 9, v: undefined })]);
    expect(f.slippage).toBe(9);
  });
});

describe("fillDays", () => {
  const base = { side: "BUY" as const, symbol: "TQQQ", dry: false, leg: "TQQQ+" as never, why: "x", herSymbol: "TQQQ" };
  const dateOf = (at: number) => (at < 1000 ? "2026-12-10" : "2026-12-11");
  const t = (o: Partial<MirrorTrade>): MirrorTrade & { diff: FillDiff } => {
    const tr = { ...base, at: 0, shares: 10, price: 50, ...o } as MirrorTrade;
    return { ...tr, diff: fillDiff(tr) };
  };
  it("groups by day, account and mode, sums slippage and delays", () => {
    const rows = fillDays(
      [
        t({ at: 100, herPrice: 49.9, herFillAt: 1 }), // +$1.00, 0.1 s
        t({ at: 500, side: "SELL", price: 50, herPrice: 50.05, herFillAt: 200 }), // +$0.50, 0.3 s
        t({ at: 600, herPrice: null }), // correction: not matched
        t({ at: 700, shares: 0, herPrice: 49 }), // nothing filled: skipped
        t({ at: 2000, herPrice: 50.02, herFillAt: 1000, herAccount: "Live …1234" }), // −$0.20
        t({ at: 2100, dry: true, herPrice: 49.99, herFillAt: 2000, herAccount: "Live …1234" }),
      ],
      dateOf,
    );
    expect(rows.map((r) => [r.date, r.account, r.dry])).toEqual([
      ["2026-12-11", "Live …1234", false],
      ["2026-12-11", "Live …1234", true],
      ["2026-12-10", "Paper", false],
    ]);
    const old = rows[2];
    expect(old).toMatchObject({ trades: 3, shares: 30, matched: 2, matchedShares: 20, slippage: 1.5, centsPerShare: 7.5, worst: 1, avgDelaySec: 0.2, maxDelaySec: 0.3 });
    expect(rows[0]).toMatchObject({ trades: 1, slippage: -0.2, centsPerShare: -2 });
  });
});

describe("take-profit at her stop", () => {
  const stop = (o: Partial<HerOpenOrder>): HerOpenOrder => ({ id: "s1", symbol: "TQQQ", side: "sell", qty: 100, filled: 0, type: "stop", stop: 44.5, ...o });
  it("her long with a sell stop: a buy-to-cover limit at her stop for my whole short", () => {
    const w = wantTakeProfits({ TQQQ: 100 }, [stop({})], { "TQQQ+": 30 }, "invert", U);
    expect(w.TQQQ).toEqual({ symbol: "TQQQ", leg: "TQQQ+", side: "BUY_TO_COVER", price: 44.5, stopPx: null, shares: 30, stopId: "s1", targetId: null });
  });
  it("her short with a buy stop: a sell limit for my long", () => {
    const w = wantTakeProfits({ SQQQ: -50 }, [stop({ symbol: "SQQQ", side: "buy", qty: 50, stop: 48.1, type: "stop_limit" })], { "SQQQ-": 7 }, "invert", U);
    expect(w.SQQQ).toMatchObject({ leg: "SQQQ-", side: "SELL", price: 48.1, shares: 7 });
  });
  it("ignores her limits (OCO take-profit half), entry stops and stops on the wrong side", () => {
    const orders = [stop({ type: "limit", stop: null }), stop({ side: "buy", stop: 50 })];
    expect(wantTakeProfits({ TQQQ: 100 }, orders, { "TQQQ+": 30 }, "invert", U)).toEqual({});
  });
  it("nearest stop first, sized by its share of her position", () => {
    const orders = [stop({ id: "far", qty: 50, stop: 43 }), stop({ id: "near", qty: 50, stop: 44 })];
    expect(wantTakeProfits({ TQQQ: 100 }, orders, { "TQQQ+": 31 }, "invert", U).TQQQ).toMatchObject({ stopId: "near", price: 44, shares: 15 });
  });
  it("none in copy, with no mirror shares, or for a leg on hold", () => {
    expect(wantTakeProfits({ TQQQ: 100 }, [stop({})], { "TQQQ+": 30 }, "copy", U)).toEqual({});
    expect(wantTakeProfits({ TQQQ: 100 }, [stop({})], {}, "invert", U)).toEqual({});
    expect(wantTakeProfits({ TQQQ: 100 }, [stop({})], { "TQQQ+": 30 }, "invert", U, { "TQQQ+": 100 })).toEqual({});
  });
  it("partly filled stop counts what is left", () => {
    expect(wantTakeProfits({ TQQQ: 100 }, [stop({ qty: 100, filled: 60 })], { "TQQQ+": 10 }, "invert", U).TQQQ?.shares).toBe(4);
  });
  it("order shape and the near-stop test", () => {
    expect(takeProfitOrder({ symbol: "TQQQ", side: "BUY_TO_COVER", price: 44.5, shares: 30 })).toEqual({
      orderType: "LIMIT",
      session: "NORMAL",
      duration: "DAY",
      orderStrategyType: "SINGLE",
      price: "44.50",
      orderLegCollection: [{ instruction: "BUY_TO_COVER", quantity: 30, instrument: { symbol: "TQQQ", assetType: "EQUITY" } }],
    });
    expect(nearStop(44.45, 44.5)).toBe(true);
    expect(nearStop(46, 44.5)).toBe(false);
    expect(nearStop(null, 44.5)).toBe(false);
  });
});

describe("stop at her profit target", () => {
  const o = (x: Partial<HerOpenOrder>): HerOpenOrder => ({ id: "x", symbol: "TQQQ", side: "sell", qty: 100, filled: 0, ...x });
  const sl = o({ id: "sl", type: "stop", stop: 44.5 });
  const tp = o({ id: "tp", type: "limit", limit: 47.25 });
  const both = { limit: true, stop: true };
  it("off by default: her profit target is not copied", () => {
    expect(wantTakeProfits({ TQQQ: 100 }, [tp], { "TQQQ+": 30 }, "invert", U)).toEqual({});
  });
  it("stop only: a buy-to-cover stop at her target for my short", () => {
    expect(wantTakeProfits({ TQQQ: 100 }, [sl, tp], { "TQQQ+": 30 }, "invert", U, {}, { limit: false, stop: true }).TQQQ).toEqual({ symbol: "TQQQ", leg: "TQQQ+", side: "BUY_TO_COVER", price: null, stopPx: 47.25, shares: 30, stopId: "", targetId: "tp" });
  });
  it("both: one want with the limit at her stop and the stop at her target", () => {
    expect(wantTakeProfits({ TQQQ: 100 }, [sl, tp], { "TQQQ+": 30 }, "invert", U, {}, both).TQQQ).toMatchObject({ price: 44.5, stopPx: 47.25, shares: 30, stopId: "sl", targetId: "tp" });
  });
  it("her short: target below, my sell stop; the nearest target; smaller size of the two", () => {
    const orders = [o({ id: "a", symbol: "SQQQ", side: "buy", type: "limit", limit: 20, qty: 50 }), o({ id: "b", symbol: "SQQQ", side: "buy", type: "limit", limit: 21, qty: 25 }), o({ id: "s", symbol: "SQQQ", side: "buy", type: "stop", stop: 23, qty: 50 })];
    expect(wantTakeProfits({ SQQQ: -50 }, orders, { "SQQQ-": 10 }, "invert", U, {}, both).SQQQ).toMatchObject({ side: "SELL", price: 23, stopPx: 21, targetId: "b", shares: 5 });
  });
  it("a buy limit under her long (an entry) is not a target", () => {
    expect(wantTakeProfits({ TQQQ: 100 }, [o({ side: "buy", type: "limit", limit: 40 })], { "TQQQ+": 30 }, "invert", U, {}, both)).toEqual({});
  });
  it("order shapes: stop alone, and both as one OCO", () => {
    expect(takeProfitOrder({ symbol: "TQQQ", side: "BUY_TO_COVER", price: null, stopPx: 47.25, shares: 30 })).toEqual({ orderType: "STOP", session: "NORMAL", duration: "DAY", orderStrategyType: "SINGLE", stopPrice: "47.25", orderLegCollection: [{ instruction: "BUY_TO_COVER", quantity: 30, instrument: { symbol: "TQQQ", assetType: "EQUITY" } }] });
    const oco = takeProfitOrder({ symbol: "TQQQ", side: "BUY_TO_COVER", price: 44.5, stopPx: 47.25, shares: 30 }) as { orderStrategyType: string; childOrderStrategies: { orderType: string }[] };
    expect(oco.orderStrategyType).toBe("OCO");
    expect(oco.childOrderStrategies.map((c) => c.orderType)).toEqual(["LIMIT", "STOP"]);
  });
  it("bracket ending: one side gone, the other unchanged", () => {
    const h = { side: "BUY_TO_COVER" as const, price: 43.83, stopPx: 44.83, shares: 100, filled: 0 };
    expect(tpSideDropped(h, { side: "BUY_TO_COVER", price: 43.83, stopPx: null, shares: 100 })).toBe(true);
    expect(tpSideDropped(h, { side: "BUY_TO_COVER", price: null, stopPx: 44.83, shares: 100 })).toBe(true);
    expect(tpSideDropped(h, { side: "BUY_TO_COVER", price: 43.5, stopPx: null, shares: 100 })).toBe(false);
    expect(tpSideDropped(h, { side: "BUY_TO_COVER", price: 43.83, stopPx: null, shares: 60 })).toBe(false);
    expect(tpSideDropped({ ...h, stopPx: null }, { side: "BUY_TO_COVER", price: 43.83, stopPx: null, shares: 100 })).toBe(false);
  });
  it("same order: prices and the shares left", () => {
    expect(tpSame({ side: "SELL", price: 44.5, stopPx: 47.25, shares: 30, filled: 0 }, { side: "SELL", price: 44.5, stopPx: 47.25, shares: 30 })).toBe(true);
    expect(tpSame({ side: "SELL", price: 44.5, stopPx: null, shares: 30, filled: 0 }, { side: "SELL", price: 44.5, stopPx: 47.25, shares: 30 })).toBe(false);
    expect(tpSame({ side: "SELL", price: 44.5, shares: 30, filled: 10 }, { side: "SELL", price: 44.5, stopPx: null, shares: 20 })).toBe(true);
  });
});

describe("stats per account copied", () => {
  const day = (at: number) => new Date(at).toISOString().slice(0, 10);
  const T = (d: string, side: "BUY" | "SELL", shares: number, herAccount?: string): MirrorTrade => ({ at: Date.parse(`${d}T15:00:00Z`), side, symbol: "TQQQ", shares, price: 45, dry: false, leg: "TQQQ-", why: "", herAccount });
  it("a day belongs to the accounts traded that day, plus the one whose shares were carried in", () => {
    const trades = [T("2026-12-07", "SELL", 10), T("2026-12-07", "BUY", 10), T("2026-12-08", "SELL", 5), T("2026-12-14", "SELL", 3, "Live …8192")];
    expect(dayAccounts(trades, "2026-12-07", day)).toEqual(["Paper"]);
    expect(dayAccounts(trades, "2026-12-10", day)).toEqual(["Paper"]); // still holding paper's 5
    expect(dayAccounts(trades, "2026-12-14", day).sort()).toEqual(["Live …8192", "Paper"]);
    expect(dayAccounts([T("2026-12-07", "SELL", 10), T("2026-12-07", "BUY", 10)], "2026-12-09", day)).toEqual([]);
  });
  it("counts the whole day, none of it, or the account's own share", () => {
    expect(accountDayPl(["Paper"], "Live …8192", 92.97, () => 1)).toBe(0);
    expect(accountDayPl(["Live …8192"], "Live …8192", 50, () => 1)).toBe(50);
    expect(accountDayPl(["Paper", "Live …8192"], "Live …8192", 50, () => 12)).toBe(12);
    expect(accountDayPl([], "Live …8192", 50, () => 1)).toBe(0);
  });
});

describe("fill delay", () => {
  it("doesn't time catch-up trades, and gives the median", () => {
    const base = { side: "SELL" as const, symbol: "TQQQ", shares: 1, price: 45, dry: false, leg: "TQQQ+", herSymbol: "TQQQ", herPrice: 45 };
    const at = Date.parse("2026-12-09T15:00:00Z");
    const trades: MirrorTrade[] = [
      { ...base, at: at + 1000, herFillAt: at, why: "her long TQQQ 0 → 1" },
      { ...base, at: at + 2000, herFillAt: at, why: "her long TQQQ 1 → 2" },
      { ...base, at: at + 3000, herFillAt: at, why: "her long TQQQ 2 → 3" },
      { ...base, at: at + 600_000, herFillAt: at, why: "check: her long TQQQ is 3, you should hold 3 (have 2)" },
    ];
    const [d] = fillDays(trades.map((t) => ({ ...t, diff: fillDiff(t) })), (x) => new Date(x).toISOString().slice(0, 10));
    expect(d.medianDelaySec).toBe(2);
    expect(d.maxDelaySec).toBe(3);
    expect(d.catchUps).toBe(1);
    expect(d.trades).toBe(4);
  });
});

describe("entry window", () => {
  const et = (hm: string) => Date.parse(`2026-12-14T${hm}:00-05:00`);
  const w = { from: "09:30", to: "11:00" };
  it("opens only inside the window", () => {
    expect(outsideEntryWindow(et("09:29"), w)).toBe(true);
    expect(outsideEntryWindow(et("09:30"), w)).toBe(false);
    expect(outsideEntryWindow(et("10:59"), w)).toBe(false);
    expect(outsideEntryWindow(et("11:00"), w)).toBe(true);
    expect(outsideEntryWindow(et("15:00"), null)).toBe(false);
  });
});

describe("where the time goes", () => {
  it("splits a listener-triggered trade into steps", () => {
    const f = 1_000_000;
    const seg = hopSegments({ herFillAt: f, hops: { source: "stream", heard: f + 120, sent: f + 125, arrived: f + 210, locked: f + 215, herRead: f + 480, schwabRead: f + 700, accepted: f + 950, filled: f + 1400 } });
    expect(seg).toEqual({ toListener: 120, listenerWait: 5, toVercel: 85, lock: 5, herRead: 265, schwabRead: 220, order: 250, fill: 450 });
  });
  it("a minute-check trade shows the wait for the check instead", () => {
    const seg = hopSegments({ herFillAt: 1000, hops: { source: "cron", arrived: 31_000, locked: 31_000, herRead: 31_300 } });
    expect(seg).toEqual({ cron: 30_000, lock: 0, herRead: 300 });
    expect(hopSegments({ herFillAt: 1000 })).toEqual({});
  });
  it("gives the median per step per day", () => {
    const at = Date.parse("2026-12-14T15:00:00Z");
    const mk = (d: number): MirrorTrade & { diff: ReturnType<typeof fillDiff> } => {
      const t: MirrorTrade = { at: at + d + 2000, side: "SELL", symbol: "TQQQ", shares: 1, price: 45, dry: false, leg: "TQQQ+", why: "A-book long", herSymbol: "TQQQ", herPrice: 45, herFillAt: at + d, hops: { source: "stream", heard: at + d + 100, sent: at + d + 100, arrived: at + d + 100 + d / 1000, locked: at + d + 200, herRead: at + d + 500 } };
      return { ...t, diff: fillDiff(t) };
    };
    const [day] = fillDays([mk(1000), mk(2000), mk(9000)], (x) => new Date(x).toISOString().slice(0, 10));
    expect(day.hopTrades).toBe(3);
    expect(day.hops?.toVercel).toBe(2);
    expect(day.hops?.herRead).toBe(300);
  });
});

describe("her lot is capped at the most she held since the entry", () => {
  it("an entry miscounted as 2 while she only ever held 1 still targets my full 100", () => {
    const e = { order: null, herLot: 2, mine: 100, peak: 1 };
    expect(legShouldHold("TQQQ+", 1, 50, e, true).target).toBe(100);
    expect(proportionalStep(1, 1, 50, e, []).kind).toBe("trade");
  });
  it("a real entry of 2 then half sold still halves", () => {
    const e = { order: null, herLot: 2, mine: 100, peak: 2 };
    expect(legShouldHold("TQQQ+", 1, 100, e, true).target).toBe(50);
  });
  it("no peak recorded (older entry): unchanged", () => {
    expect(legShouldHold("TQQQ+", 1, 100, { order: null, herLot: 2, mine: 100 }, true).target).toBe(50);
  });
});

describe("take-profit rows pair only with her stop filling", () => {
  const at = Date.parse("2026-12-14T16:20:00Z");
  const tp: MirrorTrade = { at, side: "SELL", symbol: "TQQQ", shares: 91, price: 47.2, dry: false, leg: "TQQQ+", why: "take-profit at A-book stop 47.20", herSymbol: "TQQQ", herPrice: 47.2, herFillAt: null };
  const old = { at: at - 2_707_500, side: "buy", qty: 1, symbol: "TQQQ", price: 47.42, orderId: "a" };
  it("her last exit 45 minutes earlier isn't its trigger: not timed, keeps her stop price, says so", () => {
    const r = pairWithHer(tp, [old], "invert");
    expect(r.herFillAt).toBeNull();
    expect(r.herPrice).toBe(47.2);
    expect(r.why).toMatch(/A-book stop didn't fill/);
    expect(pairWithHer(r, [old], "invert").why).toBe(r.why);
  });
  it("her exit 44 s before (the one before this position): not paired", () => {
    const r = pairWithHer(tp, [{ ...old, at: at - 44_100, price: 47.33 }], "invert");
    expect(r.herFillAt).toBeNull();
  });
  it("her stop filling a second before: paired and timed", () => {
    const r = pairWithHer(tp, [old, { ...old, at: at - 800, price: 47.21, orderId: "b" }], "invert");
    expect(r.herFillAt).toBe(at - 800);
    expect(r.herPrice).toBe(47.21);
  });
  it("other trades unchanged: still paired with her latest fill", () => {
    const r = pairWithHer({ ...tp, why: "A-book short TQQQ 1 → 0" }, [old], "invert");
    expect(r.herFillAt).toBe(old.at);
  });
});

describe("repeated log errors fold into one line", () => {
  it("counts repeats instead of filling the log", () => {
    const log: FoldLine[] = [];
    const at = Date.parse("2026-12-14T17:21:00Z");
    for (let i = 0; i < 40; i++) foldLine(log, { at: at + i * 5000, level: "error", text: `Take-profit check for TQQQ failed: Schwab 403: Access Denied ref ${1000 + i}` });
    foldLine(log, { at: at + 300_000, level: "trade", text: "Sent SELL 100 TQQQ" });
    expect(log).toHaveLength(2);
    expect(log[1].text).toMatch(/repeated 40× since 12:21 PM ET$/);
  });
  it("different errors and info lines stay separate", () => {
    const log: FoldLine[] = [];
    foldLine(log, { at: 1, level: "info", text: "A" });
    foldLine(log, { at: 2, level: "info", text: "A" });
    foldLine(log, { at: 3, level: "error", text: "X failed" });
    foldLine(log, { at: 4, level: "error", text: "Y failed" });
    expect(log).toHaveLength(4);
  });
});

describe("workingOrders: bracket legs", () => {
  it("unrolls a filled bracket's take-profit and held stop-loss, once each, skipping finished orders", async () => {
    const { workingOrders } = await import("../src/lib/mirror/logic");
    const bracket = {
      id: "p1", symbol: "TQQQ", side: "buy", qty: "1", filled_qty: "1", type: "market", status: "filled",
      legs: [
        { id: "tp1", symbol: "TQQQ", side: "sell", qty: "1", filled_qty: "0", type: "limit", status: "new", stop_price: null },
        { id: "sl1", symbol: "TQQQ", side: "sell", qty: "1", filled_qty: "0", type: "stop", status: "held", stop_price: "44.10" },
      ],
    };
    const flatLeg = { ...bracket.legs[1] }; // the same stop also listed on its own (open list)
    const old = { id: "x", symbol: "TQQQ", side: "sell", qty: "1", filled_qty: "1", type: "stop", status: "filled", stop_price: "40" };
    const other = { id: "y", symbol: "AAPL", side: "sell", qty: "1", filled_qty: "0", type: "stop", status: "new", stop_price: "1" };
    const got = workingOrders([flatLeg, bracket, old, other], ["TQQQ"]);
    expect(got.map((o) => o.id).sort()).toEqual(["sl1", "tp1"]);
    expect(got.find((o) => o.id === "sl1")).toMatchObject({ type: "stop", stop: 44.1, side: "sell", qty: 1, filled: 0 });
  });
});

describe("trades left out of the stats", () => {
  const entry = { id: "e1", symbol: "TQQQ", side: "sell_short", qty: 1 };
  it("leaving out an open A-book entry carries its position, and its closing fill is left out when it arrives", () => {
    const skip = toggleHerSkip(noSkip(), entry, true);
    expect(skip.her).toEqual({ e1: 1 });
    expect(skip.herCarry.TQQQ).toBe(-1);
    expect(keptHerFills([{ id: "a", qty: 1 }, { id: "e1", qty: 1 }], skip).map((f) => f.id)).toEqual(["a"]);
    // The next day: an add in the same direction is counted; the buy that closes the left-out share isn't.
    const r = absorbHerFills(skip, [
      { id: "n1", symbol: "TQQQ", side: "sell_short", qty: 1 },
      { id: "n2", symbol: "TQQQ", side: "buy", qty: 2 },
      { id: "n3", symbol: "TQQQ", side: "buy", qty: 1 },
    ]);
    expect(r.absorbed).toEqual([{ id: "n2", symbol: "TQQQ", qty: 1 }]);
    expect(r.skip.herCarry.TQQQ).toBe(0);
    expect(keptHerFills([{ id: "n1", qty: 1 }, { id: "n2", qty: 2 }, { id: "n3", qty: 1 }], r.skip)).toEqual([{ id: "n1", qty: 1 }, { id: "n2", qty: 1 }, { id: "n3", qty: 1 }]);
  });
  it("putting it back undoes it, and leaving out both sides of a closed trade carries nothing", () => {
    const skip = toggleHerSkip(noSkip(), entry, true);
    expect(toggleHerSkip(skip, entry, false)).toEqual({ mine: [], her: {}, herCarry: { TQQQ: 0 } });
    const both = toggleHerSkip(skip, { id: "x1", symbol: "TQQQ", side: "buy", qty: 1 }, true);
    expect(both.herCarry.TQQQ).toBe(0);
    expect(absorbHerFills(both, [{ id: "n", symbol: "TQQQ", side: "buy", qty: 1 }]).absorbed).toEqual([]);
  });
});

describe("a stop at the A-book profit target pairs with the A-book's exit, not its entry", () => {
  const mk = (at: number, side: "BUY" | "SELL", price: number) => ({ at, side, symbol: "TQQQ", shares: 200, price, dry: false, leg: "TQQQ+", why: "stop at A-book profit target 49.82", herPrice: 49.82 }) as unknown as MirrorTrade;
  const fills = [
    { at: 1_000, side: "sell_short", qty: 1, symbol: "TQQQ", price: 48.78, orderId: "a" },
    { at: 2_000, side: "buy", qty: 1, symbol: "TQQQ", price: 49.25, orderId: "b" },
    { at: 3_000, side: "buy", qty: 1, symbol: "TQQQ", price: 49.25, orderId: "c" },
    { at: 900_000, side: "sell", qty: 1, symbol: "TQQQ", price: 49.84, orderId: "d" },
  ];
  it("my cover fills first; the A-book's target fills minutes later at 49.84", () => {
    const r = pairWithHer(mk(600_000, "BUY", 49.82), fills, "invert");
    expect(r.herPrice).toBe(49.84);
    expect(r.herFillAt).toBeNull();
  });
  it("the A-book's target hasn't filled: keeps the target price and says so", () => {
    const r = pairWithHer(mk(600_000, "BUY", 49.82), fills.slice(0, 3), "invert");
    expect(r.herPrice).toBe(49.82);
    expect(r.why).toMatch(/hasn't filled/);
  });
});

describe("one point per trade", () => {
  const f = (at: number, qty: number, price: number) => ({ at, symbol: "TQQQ", qty, price });
  it("a trade runs from flat to flat; adds average in; a flip closes one and opens the next", () => {
    const r = roundTrips([f(1, 200, 50), f(2, -200, 50.5), f(3, -100, 51), f(4, -100, 52), f(5, 200, 51), f(6, 300, 51), f(7, -300, 50)]);
    expect(r.map((x) => [x.t, x.long, x.shares, x.entry, x.exit, x.pl])).toEqual([
      [2, true, 200, 50, 50.5, 100],
      [5, false, 200, 51.5, 51, 100],
      [7, true, 300, 51, 50, -300],
    ]);
  });
  it("shares held from before and a position still open aren't trades", () => {
    expect(roundTrips([f(1, -100, 50), f(2, 100, 49), f(3, 100, 48)], { TQQQ: 100 })).toEqual([]);
    expect(roundTrips([f(1, -100, 50), f(2, 100, 49), f(3, -100, 50)], { TQQQ: 100 }).map((x) => x.pl)).toEqual([100]);
  });
});

describe("one record per Schwab order (Dec 18: the 10:13 take-profit sale booked twice)", () => {
  // My TQQQ orders that day, as recorded; "tp" was recorded twice under its one Schwab order.
  const rec = (at: number, qty: number, price: number, orderId: string) => ({ at, symbol: "TQQQ", qty, price, orderId });
  const recorded = [
    rec(935, -300, 50.905, "a"), rec(944, 300, 51.5499, "b"), rec(945, 300, 51.3983, "c"), rec(1006, -300, 50.8918, "d"),
    rec(1006.5, 300, 50.95, "e"), rec(1013, -300, 51.33, "tp"), rec(1013.3, -300, 51.33, "tp"),
    rec(1014, -300, 51.2401, "f"), rec(1024, 300, 51.79, "g"), rec(1031, -300, 51.765, "h"), rec(1047, 300, 52.3509, "i"), rec(1048, -300, 52.455, "j"),
  ];
  it("the repeat is dropped, so the day is 5 closed trades and 1 open", () => {
    const kept = oneRecordPerOrder(recorded, () => true);
    expect(kept).toHaveLength(11);
    const trips = roundTrips(kept);
    expect(trips.map((x) => x.pl)).toEqual([-193.47, -151.95, 114, -164.97, -175.77]);
    expect(Math.round(trips.reduce((n, x) => n + x.pl, 0) * 100) / 100).toBe(-572.16);
    // with the repeat, the chart saw only 3 (the extra sale left a short that never went flat)
    expect(roundTrips(recorded)).toHaveLength(3);
  });
  it("records without an order id, or with one Schwab has no fill for, are kept", () => {
    const r = [{ orderId: null }, { orderId: "x" }, { orderId: "x" }, { orderId: "y" }, { orderId: "y" }];
    expect(oneRecordPerOrder(r, (id) => id === "y")).toEqual([{ orderId: null }, { orderId: "x" }, { orderId: "x" }, { orderId: "y" }]);
  });
});
