import { describe, expect, it } from "vitest";
import {
  diffPositions,
  emptyLegs,
  limitPrice,
  marketSession,
  mirrorOrder,
  parseAlpacaPositions,
  sellShares,
  sizeBuy,
  type Legs,
  type SizingConfig,
} from "../src/lib/mirror/logic";

const legs = (o: Partial<Legs> = {}): Legs => ({ ...emptyLegs(), ...o });

describe("inverse mirror: diff and legs", () => {
  it("first run records her baseline and trades nothing", () => {
    const r = diffPositions(null, { TQQQ: 100, SQQQ: 0 }, legs());
    expect(r.intents).toEqual([]);
    expect(r.baselined).toEqual(["TQQQ", "SQQQ"]);
  });
  it("a symbol seen for the first time is a baseline too", () => {
    const r = diffPositions({ TQQQ: 10 }, { TQQQ: 10, SQQQ: 50 }, legs());
    expect(r.intents).toEqual([]);
    expect(r.baselined).toEqual(["SQQQ"]);
  });
  it("an unchanged position does nothing", () => {
    expect(diffPositions({ TQQQ: 10, SQQQ: -5 }, { TQQQ: 10, SQQQ: -5 }, legs({ "TQQQ+": 3 })).intents).toEqual([]);
  });
  it("her long grows: BUY the opposite ETF on leg X+", () => {
    const [i] = diffPositions({ TQQQ: 0, SQQQ: 0 }, { TQQQ: 40, SQQQ: 0 }, legs()).intents;
    expect(i).toMatchObject({ leg: "TQQQ+", side: "BUY", symbol: "SQQQ", shares: null, herShares: 40 });
    const [j] = diffPositions({ TQQQ: 0, SQQQ: 5 }, { TQQQ: 0, SQQQ: 8 }, legs()).intents;
    expect(j).toMatchObject({ leg: "SQQQ+", side: "BUY", symbol: "TQQQ", herShares: 3 });
  });
  it("her long shrinks: SELL the same fraction of the leg (rounded)", () => {
    const [i] = diffPositions({ TQQQ: 100, SQQQ: 0 }, { TQQQ: 75, SQQQ: 0 }, legs({ "TQQQ+": 10 })).intents;
    expect(i).toMatchObject({ leg: "TQQQ+", side: "SELL", symbol: "SQQQ", shares: 3 }); // round(10 × 25/100) = 3
  });
  it("her long goes to zero: SELL every share of the leg", () => {
    const [i] = diffPositions({ TQQQ: 100, SQQQ: 0 }, { TQQQ: 0, SQQQ: 0 }, legs({ "TQQQ+": 7 })).intents;
    expect(i).toMatchObject({ side: "SELL", symbol: "SQQQ", shares: 7 });
  });
  it("her short grows: BUY the same ETF on leg X-", () => {
    const [i] = diffPositions({ TQQQ: 0, SQQQ: 0 }, { TQQQ: -30, SQQQ: 0 }, legs()).intents;
    expect(i).toMatchObject({ leg: "TQQQ-", side: "BUY", symbol: "TQQQ", herShares: 30 });
  });
  it("her short is covered: SELL the fraction, all of it when fully covered", () => {
    const [part] = diffPositions({ TQQQ: -40, SQQQ: 0 }, { TQQQ: -10, SQQQ: 0 }, legs({ "TQQQ-": 8 })).intents;
    expect(part).toMatchObject({ leg: "TQQQ-", side: "SELL", symbol: "TQQQ", shares: 6 }); // round(8 × 30/40)
    const [all] = diffPositions({ TQQQ: -40, SQQQ: 0 }, { TQQQ: 0, SQQQ: 0 }, legs({ "TQQQ-": 8 })).intents;
    expect(all).toMatchObject({ side: "SELL", symbol: "TQQQ", shares: 8 });
  });
  it("a long-to-short flip closes one leg and opens the other, sell first", () => {
    const r = diffPositions({ TQQQ: 50, SQQQ: 0 }, { TQQQ: -20, SQQQ: 0 }, legs({ "TQQQ+": 4 }));
    expect(r.intents.map((i) => [i.leg, i.side, i.symbol, i.shares])).toEqual([
      ["TQQQ+", "SELL", "SQQQ", 4],
      ["TQQQ-", "BUY", "TQQQ", null],
    ]);
  });
  it("selling when the leg holds nothing is a note, not an order", () => {
    const r = diffPositions({ TQQQ: 50, SQQQ: 0 }, { TQQQ: 20, SQQQ: 0 }, legs());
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
  const c: SizingConfig = { mode: "shares", shares: 1, ratio: 1, fixedDollars: 500, maxOrderDollars: 1000, maxPositionDollars: 5000 };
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
    expect(limitPrice("BUY", 49.9, 50)).toBe(50.25);
    expect(limitPrice("SELL", 50, 50.1)).toBe(49.75);
    expect(mirrorOrder("BUY", "SQQQ", 3, "regular", 10, 10.01)).toMatchObject({ orderType: "MARKET", session: "NORMAL", duration: "DAY", orderStrategyType: "SINGLE" });
    expect(mirrorOrder("SELL", "TQQQ", 2, "extended", 80, 80.2)).toMatchObject({ orderType: "LIMIT", session: "SEAMLESS", price: "79.60" });
  });
  it("reads Alpaca positions (string qty, negative short, missing = 0)", () => {
    expect(parseAlpacaPositions([{ symbol: "TQQQ", qty: "-12", side: "short" }, { symbol: "AAPL", qty: "5" }])).toEqual({ TQQQ: -12, SQQQ: 0 });
  });
});
