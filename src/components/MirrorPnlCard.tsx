"use client";

import { useEffect, useState } from "react";
import { Bar, CartesianGrid, Cell, ComposedChart, Legend, Line, ReferenceLine, ResponsiveContainer, Tooltip, XAxis, YAxis } from "recharts";
import type { MirrorPnl, PnlPoint } from "@/lib/mirror/engine";
import { HOP_STEPS, hopSegments, roundTrips, type RoundTrip } from "@/lib/mirror/logic";
import { money, plClass } from "./format";

const timeET = (ms: number) => new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", hour: "numeric", minute: "2-digit" }).format(new Date(ms));
/** 850 -> "850 ms", 2300 -> "2.3 s". */
const ms = (v: number) => (Math.abs(v) >= 1000 ? `${(v / 1000).toFixed(1)} s` : `${v} ms`);
const pts = (v: number) => `${v > 0 ? "+" : v < 0 ? "−" : ""}${Math.abs(v).toFixed(2)}`;
const compact = (v: number) => (Math.abs(v) >= 1000 ? `${v < 0 ? "−" : ""}$${(Math.abs(v) / 1000).toFixed(1)}k` : money(v));
/** The curve's value at time t (the last point at or before it). */
const at = (curve: PnlPoint[], t: number) => {
  let v = curve[0]?.pl ?? 0;
  for (const p of curve) if (p.t <= t) v = p.pl;
  return v;
};

function Tile({ label, v, note, cost }: { label: string; v: number | null; note?: string; cost?: boolean }) {
  return (
    <div className="rounded-lg bg-surface-2 p-2">
      <div className="text-xs uppercase tracking-wide text-muted">{label}</div>
      <div className={`text-lg font-bold ${v === null ? "text-muted" : plClass(cost ? -v : v)}`}>{v === null ? "—" : money(v, { sign: true, cents: Math.abs(v) < 1000 })}</div>
      {note && <div className="text-xs text-muted">{note}</div>}
    </div>
  );
}

/** Today's equity curves (her account vs. the mirror's trades) with every trade marked, plus today / week P/L. */
export function MirrorPnlCard() {
  const [d, setD] = useState<MirrorPnl | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [tick, setTick] = useState(0);
  const [skipMsg, setSkipMsg] = useState<string | null>(null);
  // Leave a trade out of the stats (or count it again); the numbers reload after.
  const skip = async (who: "mine" | "her", id: string, on: boolean) => {
    setSkipMsg(null);
    const r = await fetch("/api/mirror/action", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ action: "statsSkip", who, id, on }) })
      .then((x) => x.json() as Promise<{ ok?: boolean; error?: string }>)
      .catch(() => ({ ok: false, error: "Couldn't save" }));
    if (!r.ok) setSkipMsg(r.error ?? "Couldn't save");
    setTick((n) => n + 1);
  };
  useEffect(() => {
    const load = () =>
      fetch("/api/mirror/pnl", { cache: "no-store" })
        .then((r) => r.json())
        .then((j: MirrorPnl) => {
          setD(j);
          setErr(null);
        })
        .catch(() => setErr("Couldn't load P/L"));
    void load();
    const t = setInterval(load, 60_000);
    return () => clearInterval(t);
  }, [tick]);
  if (err) return <div className="text-sm text-loss">{err}</div>;
  if (!d) return <div className="text-sm text-muted">Loading P/L…</div>;

  const kindNote = d.kind === "dry" ? "dry-run trades" : "live trades";
  const myMarks = d.mine.trades.map((t) => ({ t: t.at, y: at(d.mine.curve, t.at), buy: t.side === "BUY", id: t.key ?? null, text: `${(t.instruction ?? t.side).replace(/_/g, " ")} ${t.shares} ${t.symbol} @ ${t.price}` }));
  const herMarks = d.her.fills.map((f) => ({ t: f.at, y: at(d.her.curve, f.at), buy: f.side.toLowerCase() !== "sell", id: f.id, text: `${f.side} ${f.qty} ${f.symbol} @ ${f.price}` }));
  // One point per closed trade of mine (flat to flat), from the same fills as the lists below.
  const myTrips = roundTrips(d.mine.trades.filter((t) => t.shares > 0).map((t) => ({ at: t.at, symbol: t.symbol, qty: (t.side === "BUY" ? 1 : -1) * t.shares, price: t.price })));
  const tripTotal = Math.round(myTrips.reduce((n, x) => n + x.pl, 0) * 100) / 100;
  const diff = (a: number | null, b: number | null) => (a === null || b === null ? null : Math.round((a - b) * 100) / 100);
  const lagTotal = d.mine.trades.reduce((n, t) => n + (t.diff.lagCost ?? 0), 0);
  const anyLag = d.mine.trades.some((t) => t.diff.lagCost !== null);
  const anyEstimated = d.mine.trades.some((t) => t.diff.estimated);
  // Start the chart at today's first trade (hers or mine); before that both lines are flat.
  const firstTrade = Math.min(...d.her.fills.map((f) => f.at), ...d.mine.trades.map((t) => t.at));
  const clip = (curve: PnlPoint[]) => {
    if (!Number.isFinite(firstTrade)) return curve;
    const after = curve.filter((p) => p.t >= firstTrade);
    return after.length && after[0].t > firstTrade ? [{ t: firstTrade, pl: at(curve, firstTrade) }, ...after] : after;
  };
  const herCurve = clip(d.her.curve);
  const myCurve = clip(d.mine.curve);
  const hasChart = myCurve.length > 1 || herCurve.length > 1;
  const herPts = d.points?.her ?? [];
  const myPts = d.points?.mine ?? [];
  const lastPts = (c: { pts: number }[]) => (c.length ? c[c.length - 1].pts : null);

  return (
    <div className="space-y-3">
      {d.account && <div className="text-xs text-muted">Stats for the A-book {d.account} account: my side counts only trades copied from it.</div>}
      <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
        <Tile label="A-book today" v={d.her.today} note="whole A-book Alpaca account" />
        <Tile label="A-book this week" v={d.her.week} note="since Monday" />
        <Tile label="Me today" v={d.mine.today} note={d.kind === "live" ? `my Schwab fills in these tickers${d.account ? `, copied from ${d.account}` : ""}` : `mirror ${kindNote}`} />
        <Tile label="Me this week" v={d.mine.week} note="since Monday" />
      </div>
      <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
        <Tile label="A-book tickers today" v={d.her.symbolsToday} note="just the mirrored tickers" />
        <Tile label="Difference today" v={diff(d.mine.today, d.her.symbolsToday)} note="me − A-book, mirrored tickers" />
        <Tile label="Difference this week" v={diff(d.mine.week, d.her.week)} note="me − whole A-book account" />
        <Tile label="Slippage today" v={anyLag ? Math.round(lagTotal * 100) / 100 : null} cost note={`my fill prices vs A-book's × my shares${anyEstimated ? " (≈ partly estimated)" : ""}; − = I got a better price`} />
      </div>
      {d.her.error && <div className="text-xs text-loss">A-book P/L: {d.her.error}</div>}
      {d.mine.error && <div className="text-xs text-loss">My P/L: {d.mine.error}</div>}
      {hasChart ? (
        <div className="h-64 w-full">
          <ResponsiveContainer width="100%" height="100%">
            <ComposedChart margin={{ top: 10, right: 12, bottom: 4, left: 4 }}>
              <CartesianGrid stroke="var(--axis)" strokeOpacity={0.3} vertical={false} />
              <XAxis dataKey="t" type="number" domain={["dataMin", "dataMax"]} scale="time" tickFormatter={timeET} tick={{ fill: "var(--muted)", fontSize: 11 }} tickLine={false} axisLine={{ stroke: "var(--axis)" }} allowDuplicatedCategory={false} />
              <YAxis tickFormatter={compact} tick={{ fill: "var(--muted)", fontSize: 11 }} tickLine={false} axisLine={false} width={56} />
              <ReferenceLine y={0} stroke="var(--axis)" />
              <Tooltip
                contentStyle={{ background: "var(--surface-2)", border: "1px solid var(--border)", borderRadius: 8, fontSize: 12 }}
                labelStyle={{ color: "var(--ink-2)" }}
                labelFormatter={(t) => timeET(Number(t))}
                formatter={(v, name, item) => {
                  const text = (item?.payload as { text?: string } | undefined)?.text;
                  return [text ?? money(Number(v), { sign: true }), name];
                }}
              />
              <Legend wrapperStyle={{ fontSize: 12 }} />
              <Line data={herCurve} dataKey="pl" name="A-book P/L" type="linear" stroke="#a78bfa" strokeWidth={2} dot={false} isAnimationActive={false} />
              <Line data={myCurve} dataKey="pl" name="My P/L" type="linear" stroke="#38bdf8" strokeWidth={2} dot={false} isAnimationActive={false} />
            </ComposedChart>
          </ResponsiveContainer>
        </div>
      ) : (
        <div className="text-sm text-muted">No curve yet today: it fills in once a minute while the market is open and there are trades or positions.</div>
      )}
      {(herPts.length > 1 || myPts.length > 1) && (
        <div className="space-y-1">
          <div className="flex flex-wrap items-baseline justify-between gap-2 text-xs">
            <span className="font-semibold text-ink-2">Points today (P/L per share)</span>
            <span>
              <span className="text-muted">the A-book </span>
              <span className={plClass(lastPts(herPts) ?? 0)}>{lastPts(herPts) === null ? "—" : pts(lastPts(herPts)!)}</span>
              <span className="text-muted"> · me </span>
              <span className={plClass(lastPts(myPts) ?? 0)}>{lastPts(myPts) === null ? "—" : pts(lastPts(myPts)!)}</span>
            </span>
          </div>
          <div className="h-56 w-full">
            <ResponsiveContainer width="100%" height="100%">
              <ComposedChart margin={{ top: 10, right: 12, bottom: 4, left: 4 }}>
                <CartesianGrid stroke="var(--axis)" strokeOpacity={0.3} vertical={false} />
                <XAxis dataKey="t" type="number" domain={["dataMin", "dataMax"]} scale="time" tickFormatter={timeET} tick={{ fill: "var(--muted)", fontSize: 11 }} tickLine={false} axisLine={{ stroke: "var(--axis)" }} allowDuplicatedCategory={false} />
                <YAxis tickFormatter={pts} tick={{ fill: "var(--muted)", fontSize: 11 }} tickLine={false} axisLine={false} width={56} />
                <ReferenceLine y={0} stroke="var(--axis)" />
                <Tooltip
                  contentStyle={{ background: "var(--surface-2)", border: "1px solid var(--border)", borderRadius: 8, fontSize: 12 }}
                  labelStyle={{ color: "var(--ink-2)" }}
                  labelFormatter={(t) => timeET(Number(t))}
                  formatter={(v, name) => [`${pts(Number(v))} pts`, name]}
                />
                <Legend wrapperStyle={{ fontSize: 12 }} />
                <Line data={herPts} dataKey="pts" name="A-book points" type="linear" stroke="#a78bfa" strokeWidth={2} dot={false} isAnimationActive={false} />
                <Line data={myPts} dataKey="pts" name="My points" type="linear" stroke="#38bdf8" strokeWidth={2} dot={false} isAnimationActive={false} />
              </ComposedChart>
            </ResponsiveContainer>
          </div>
          <div className="text-xs text-muted">
            Each trade&apos;s P/L ÷ its size (the most shares held in it), added up through the day, so A-book 1,040 shares and my 1 compare
            directly. Marked with 1-minute closes{d.points?.error ? ` (${d.points.error})` : ""}.
          </div>
        </div>
      )}
      {myTrips.length > 0 && (
        <div className="space-y-1">
          <div className="flex flex-wrap items-baseline justify-between gap-2 text-xs">
            <span className="font-semibold text-ink-2">My trades today (P/L of each, in $)</span>
            <span>
              <span className="text-muted">
                {myTrips.length} closed · {myTrips.filter((x) => x.pl > 0).length} up / {myTrips.filter((x) => x.pl < 0).length} down ·{" "}
              </span>
              <span className={plClass(tripTotal)}>{money(tripTotal, { sign: true, cents: true })}</span>
            </span>
          </div>
          <div className="h-56 w-full">
            <ResponsiveContainer width="100%" height="100%">
              <ComposedChart data={myTrips.map((x, n) => ({ ...x, n }))} margin={{ top: 10, right: 12, bottom: 4, left: 4 }}>
                <CartesianGrid stroke="var(--axis)" strokeOpacity={0.3} vertical={false} />
                {/* one evenly spaced bar per trade, in the order they closed, labeled with the close time */}
                <XAxis dataKey="n" type="category" tickFormatter={(n) => timeET(myTrips[Number(n)]?.t ?? 0)} tick={{ fill: "var(--muted)", fontSize: 11 }} tickLine={false} axisLine={{ stroke: "var(--axis)" }} interval="preserveStartEnd" minTickGap={12} />
                <YAxis tickFormatter={compact} tick={{ fill: "var(--muted)", fontSize: 11 }} tickLine={false} axisLine={false} width={56} />
                <ReferenceLine y={0} stroke="var(--axis)" />
                <Tooltip
                  cursor={{ fill: "var(--axis)", fillOpacity: 0.15 }}
                  content={({ active, payload }) => {
                    const x = active ? (payload?.[0]?.payload as RoundTrip | undefined) : undefined;
                    if (!x) return null;
                    return (
                      <div className="rounded-lg border border-border bg-surface-2 px-2.5 py-1.5 text-xs">
                        <div className="text-ink-2">
                          {timeET(x.openedAt)} – {timeET(x.t)}
                        </div>
                        <div className={`text-sm font-bold ${plClass(x.pl)}`}>{money(x.pl, { sign: true, cents: true })}</div>
                        <div className="text-ink-2">
                          {x.long ? "long" : "short"} {x.shares} {x.symbol} · {x.entry.toFixed(2)} → {x.exit.toFixed(2)}
                        </div>
                        <div className={plClass(x.pl)}>
                          {(() => {
                            const c = ((x.exit - x.entry) * (x.long ? 1 : -1)) * 100;
                            return `${c > 0 ? "+" : c < 0 ? "−" : ""}${Math.abs(c).toFixed(1)}¢ a share`;
                          })()}
                        </div>
                      </div>
                    );
                  }}
                />
                <Bar dataKey="pl" name="My trades" maxBarSize={36} radius={[4, 4, 0, 0]} isAnimationActive={false}>
                  {myTrips.map((x, i) => (
                    <Cell key={i} fill={x.pl >= 0 ? "var(--gain)" : "var(--loss)"} />
                  ))}
                </Bar>
              </ComposedChart>
            </ResponsiveContainer>
          </div>
          <div className="text-xs text-muted">
            One bar per closed trade of mine (from flat back to flat), in the order they closed, at its own P/L from my Schwab fills: <span className="text-gain">■</span> up{" "}
            <span className="text-loss">■</span> down; the time under a bar is when that trade closed. Not added up, and a position still open isn&apos;t shown. Adding to or
            trimming a position without going flat stays one trade.
          </div>
        </div>
      )}
      {d.mine.trades.length > 0 && (
        <div className="overflow-x-auto">
          <div className="mb-1 text-xs font-semibold text-ink-2">Fills: A-book&apos;s vs mine</div>
          <table className="w-full text-xs">
            <thead className="text-left text-muted">
              <tr>
                <th className="py-1 pr-2 font-normal">A-book fill</th>
                <th className="py-1 pr-2 font-normal">My order</th>
                <th className="py-1 pr-2 text-right font-normal">Delay</th>
                <th className="py-1 pr-2 font-normal" title="where the delay went, step by step (ms)">Where the time went</th>
                <th className="py-1 pr-2 text-right font-normal">A-book ETF moved</th>
                <th className="py-1 pr-2 text-right font-normal">Mine − A-book&apos;s</th>
                <th className="py-1 text-right font-normal">Slippage</th>
              </tr>
            </thead>
            <tbody>
              {d.mine.trades.map((t, i) => (
                <tr key={i} className="border-t border-border/50">
                  <td className="py-1 pr-2">
                    {t.herPrice ? (
                      <>
                        <span className="text-muted">{t.herFillAt ? timeET(t.herFillAt) : "—"}</span> {t.why} @ {t.herPrice}
                      </>
                    ) : (
                      <span className="text-muted">{t.leg.includes("*") ? t.why : "not known"}</span>
                    )}
                  </td>
                  <td className="py-1 pr-2">
                    <span className="text-muted">{timeET(t.at)}</span> <span className={t.side === "BUY" ? "text-gain" : "text-loss"}>{(t.instruction ?? t.side).replace(/_/g, " ")} {t.shares} {t.symbol} @ {t.price}</span>
                  </td>
                  <td className="py-1 pr-2 text-right">{t.diff.delaySec === null ? "—" : `${t.diff.delaySec}s`}</td>
                  <td className="py-1 pr-2 text-muted">
                    {(() => {
                      const seg = hopSegments(t);
                      const parts = HOP_STEPS.filter((h) => seg[h.key] !== undefined);
                      if (!parts.length) return "—";
                      return parts.map((h, j) => (
                        <span key={h.key} title={h.tip} className="whitespace-nowrap">
                          {j ? " · " : ""}
                          {h.short} <span className="text-ink-2">{ms(seg[h.key]!)}</span>
                        </span>
                      ));
                    })()}
                  </td>
                  <td className="py-1 pr-2 text-right">{t.diff.herMovePct === null ? "—" : `${t.diff.herMovePct > 0 ? "+" : ""}${t.diff.herMovePct}%`}</td>
                  <td className="py-1 pr-2 text-right">{t.diff.perShare === null ? <span className="text-muted">other ETF</span> : `${t.diff.perShare > 0 ? "+" : ""}${t.diff.perShare.toFixed(4)}/sh`}</td>
                  <td className={`py-1 text-right ${t.diff.lagCost === null ? "text-muted" : t.diff.lagCost > 0 ? "text-loss" : "text-gain"}`}>
                    {t.diff.lagCost === null ? "—" : `${t.diff.estimated ? "≈ " : ""}${money(t.diff.lagCost, { sign: true, cents: true })}`}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          <div className="mt-1 text-xs text-muted">
            My actual Schwab fill price vs A-book fill price, × my shares; + = it cost me (I bought higher or sold lower than the A-book
            traded), − = I got a better price. Trades from before the switch to A-book exact ticker (&ldquo;other ETF&rdquo;) are estimated.
          </div>
        </div>
      )}
      {skipMsg && <div className="text-xs text-loss">{skipMsg}</div>}
      <div className="text-xs text-muted">
        &quot;leave out&quot; removes a trade from every number on this page (P/L, accuracy, points, slippage); it changes nothing at Schwab or Alpaca. Leave out both the entry and
        the exit of a trade of mine. An A-book entry left out while still open takes its closing fill with it.
      </div>
      <div className="grid gap-3 sm:grid-cols-2 text-xs">
        <div>
          <div className="mb-1 font-semibold text-ink-2">A-book trades today ({herMarks.length})</div>
          {herMarks.length ? (
            <ul className="space-y-0.5">
              {herMarks.map((m, i) => (
                <li key={i}>
                  <span className="text-muted">{timeET(m.t)}</span> <span className={m.buy ? "text-gain" : "text-loss"}>{m.text}</span>{" "}
                  <button type="button" className="text-muted underline" title="Leave this fill out of the stats" onClick={() => void skip("her", m.id, true)}>
                    leave out
                  </button>
                </li>
              ))}
            </ul>
          ) : (
            <div className="text-muted">None</div>
          )}
          {(d.her.skipped ?? []).length > 0 && (
            <ul className="mt-2 space-y-0.5 border-t border-border/50 pt-1">
              <li className="text-muted">Left out of the stats:</li>
              {d.her.skipped.map((f) => (
                <li key={f.id}>
                  <span className="text-muted line-through">
                    {timeET(f.at)} {f.side} {f.qty} {f.symbol} @ {f.price}
                  </span>{" "}
                  <button type="button" className="text-accent underline" onClick={() => void skip("her", f.id, false)}>
                    count again
                  </button>
                </li>
              ))}
            </ul>
          )}
        </div>
        <div>
          <div className="mb-1 font-semibold text-ink-2">
            My mirror trades today ({myMarks.length}, {kindNote})
          </div>
          {myMarks.length ? (
            <ul className="space-y-0.5">
              {myMarks.map((m, i) => (
                <li key={i}>
                  <span className="text-muted">{timeET(m.t)}</span> <span className={m.buy ? "text-gain" : "text-loss"}>{m.text}</span>{" "}
                  {m.id && (
                    <button type="button" className="text-muted underline" title="Leave this order out of the stats" onClick={() => void skip("mine", m.id!, true)}>
                      leave out
                    </button>
                  )}
                </li>
              ))}
            </ul>
          ) : (
            <div className="text-muted">None</div>
          )}
          {(d.mine.skipped ?? []).length > 0 && (
            <ul className="mt-2 space-y-0.5 border-t border-border/50 pt-1">
              <li className="text-muted">Left out of the stats:</li>
              {d.mine.skipped.map((t) => (
                <li key={t.key}>
                  <span className="text-muted line-through">
                    {timeET(t.at)} {(t.instruction ?? t.side).replace(/_/g, " ")} {t.shares} {t.symbol} @ {t.price}
                  </span>{" "}
                  <button type="button" className="text-accent underline" onClick={() => void skip("mine", t.key, false)}>
                    count again
                  </button>
                </li>
              ))}
            </ul>
          )}
          <div className="mt-1 text-muted">{d.kind === "live" ? "Prices are your actual Schwab fills." : "Dry run: prices are the quote when the order would have been sent (ask for buys, bid for sells)."}</div>
        </div>
      </div>
    </div>
  );
}
