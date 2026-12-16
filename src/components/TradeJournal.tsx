"use client";

import { useMemo, useState } from "react";
import { Area, AreaChart, Bar, BarChart, Cell, PolarAngleAxis, PolarGrid, PolarRadiusAxis, Radar, RadarChart, ReferenceLine, ResponsiveContainer, Tooltip, XAxis, YAxis } from "recharts";
import { journalStats, monthGrid, type JournalTrade } from "@/lib/journal";
import { money, plClass } from "./format";
import { usePref } from "./usePref";

type Range = "all" | "30d" | "month";

const compact = (v: number) => (Math.abs(v) >= 1000 ? `${v < 0 ? "−" : ""}$${(Math.abs(v) / 1000).toFixed(Math.abs(v) >= 10000 ? 0 : 1)}k` : money(v));
const shortDate = (d: string) => new Date(`${d}T12:00:00Z`).toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" });
const longDate = (d: string) => new Date(`${d}T12:00:00Z`).toLocaleDateString("en-US", { weekday: "short", month: "short", day: "numeric", year: "numeric", timeZone: "UTC" });
const tip = { contentStyle: { background: "var(--surface-2)", border: "1px solid var(--border)", borderRadius: 8, fontSize: 12 }, labelStyle: { color: "var(--ink-2)" }, itemStyle: { color: "var(--ink)" } };
const tick = { fill: "var(--muted)", fontSize: 11 };

function Chips<T extends string>({ value, set, options }: { value: T; set: (v: T) => void; options: [T, string][] }) {
  return (
    <div className="flex overflow-hidden rounded-lg border border-border text-xs">
      {options.map(([k, label]) => (
        <button key={k} onClick={() => set(k)} className={`px-2.5 py-1 ${value === k ? "bg-accent text-page" : "text-ink-2"}`}>
          {label}
        </button>
      ))}
    </div>
  );
}

/** Half-ring split between wins and losses (and flat, in gray), with a gap between the parts. */
function SplitArc({ wins, flat, losses }: { wins: number; flat: number; losses: number }) {
  const total = wins + flat + losses;
  const R = 34;
  const len = Math.PI * R;
  const parts = [
    { n: wins, color: "var(--gain)" },
    { n: flat, color: "var(--muted)" },
    { n: losses, color: "var(--loss)" },
  ].filter((p) => p.n > 0);
  const gap = parts.length > 1 ? 3 : 0;
  const usable = len - gap * (parts.length - 1);
  let at = 0;
  return (
    <svg viewBox="0 0 80 44" className="h-11 w-20 shrink-0" aria-hidden>
      <path d="M 6 40 A 34 34 0 0 1 74 40" fill="none" stroke="var(--border)" strokeWidth="6" strokeLinecap="round" />
      {total > 0 &&
        parts.map((p, i) => {
          const seg = (p.n / total) * usable;
          const el = <path key={i} d="M 6 40 A 34 34 0 0 1 74 40" fill="none" stroke={p.color} strokeWidth="6" strokeDasharray={`${seg} ${len}`} strokeDashoffset={-at} />;
          at += seg + gap;
          return el;
        })}
    </svg>
  );
}

function Stat({ label, value, sub, tone, children }: { label: string; value: string; sub?: React.ReactNode; tone?: string; children?: React.ReactNode }) {
  return (
    <div className="flex items-center justify-between gap-3 rounded-2xl border border-border bg-surface p-4">
      <div className="min-w-0">
        <div className="text-sm text-ink-2">{label}</div>
        <div className={`mt-1 text-2xl font-bold leading-tight ${tone ?? "text-ink"}`}>{value}</div>
        {sub && <div className="mt-1 text-xs text-ink-2">{sub}</div>}
      </div>
      {children}
    </div>
  );
}

const SPX = "SPX|option";
const DEFAULT_PICK = [SPX];
const instrumentKey = (t: JournalTrade) => `${t.symbol}|${t.kind}`;
const instrumentLabel = (k: string) => {
  const [sym, kind] = k.split("|");
  return `${sym} ${kind === "option" ? "options" : "stock"}`;
};

/** Trade journal: win rates, profit factor, edge score, running and daily P/L, recent trades and a month calendar. */
export function TradeJournal({ trades, today }: { trades: JournalTrade[]; today: string }) {
  // Which instruments count: SPX options unless others are switched on.
  const [picked, setPicked] = usePref<string[]>("journal-instruments", DEFAULT_PICK, (v) => Array.isArray(v) && v.length > 0 && v.every((x) => typeof x === "string"));
  const [range, setRange] = usePref<Range>("journal-range", "all", (v) => v === "all" || v === "30d" || v === "month");
  const [month, setMonth] = useState(today.slice(0, 7));
  const [showAll, setShowAll] = useState(false);

  const instruments = useMemo(() => {
    const keys = new Set(trades.map(instrumentKey));
    keys.add(SPX);
    return [...keys].sort((x, y) => (x === SPX ? -1 : y === SPX ? 1 : x.localeCompare(y)));
  }, [trades]);
  const all = instruments.every((k) => picked.includes(k));
  const toggle = (k: string) => {
    const next = picked.includes(k) ? picked.filter((x) => x !== k) : [...picked, k];
    setPicked(next.length ? next : [SPX]);
  };
  const byKind = useMemo(() => trades.filter((t) => picked.includes(instrumentKey(t))), [trades, picked]);
  const shown = useMemo(() => {
    if (range === "all") return byKind;
    const from = range === "month" ? `${today.slice(0, 7)}-01` : new Date(Date.parse(`${today}T12:00:00Z`) - 30 * 86_400_000).toISOString().slice(0, 10);
    return byKind.filter((t) => t.date >= from);
  }, [byKind, range, today]);
  const s = useMemo(() => journalStats(shown), [shown]);
  // The calendar always covers every day (of the kind chosen), whatever the range above.
  const calDays = useMemo(() => journalStats(byKind).days, [byKind]);
  const grid = useMemo(() => monthGrid(month, calDays), [month, calDays]);
  const monthPl = grid.reduce((n, w) => n + w.pl, 0);
  const moveMonth = (d: number) => {
    const [y, m] = month.split("-").map(Number);
    setMonth(new Date(Date.UTC(y, m - 1 + d, 1)).toISOString().slice(0, 7));
  };
  const list = showAll ? shown : shown.slice(0, 10);

  return (
    <section className="space-y-3">
      <div className="flex flex-wrap items-center gap-2 border-b border-ink/60 pb-2">
        <h2 className="text-xl font-bold">Trade journal</h2>
        <div className="ml-auto flex flex-wrap gap-2">
          {instruments.length > 1 && (
            <div className="flex flex-wrap overflow-hidden rounded-lg border border-border text-xs" role="group" aria-label="Instruments shown">
              {instruments.map((k) => (
                <button key={k} type="button" aria-pressed={picked.includes(k)} onClick={() => toggle(k)} className={`px-2.5 py-1 font-semibold ${picked.includes(k) ? "bg-accent text-page" : "text-ink-2 hover:text-ink"}`}>
                  {instrumentLabel(k)}
                </button>
              ))}
              <button type="button" aria-pressed={all} onClick={() => setPicked(all ? [SPX] : instruments)} className={`border-l border-border px-2.5 py-1 font-semibold ${all ? "bg-accent text-page" : "text-ink-2 hover:text-ink"}`}>
                All
              </button>
            </div>
          )}
          <Chips value={range} set={setRange} options={[["all", "All time"], ["30d", "30 days"], ["month", "This month"]]} />
        </div>
      </div>
      {!shown.length ? (
        <div className="card p-4 text-sm text-muted">No closed trades {range === "all" ? "yet" : "in this period"}.</div>
      ) : (
        <>
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 xl:grid-cols-5">
            <Stat label={`Net P/L · ${s.trades} trade${s.trades === 1 ? "" : "s"}`} value={money(s.net, { sign: true })} tone={plClass(s.net)} sub={`Avg ${money(s.expectancy, { sign: true, cents: true })} / trade`} />
            <Stat label="Trade win %" value={s.winPct === null ? "—" : `${s.winPct}%`} sub={`${s.wins} won · ${s.flat ? `${s.flat} flat · ` : ""}${s.losses} lost`}>
              <SplitArc wins={s.wins} flat={s.flat} losses={s.losses} />
            </Stat>
            <Stat label="Profit factor" value={s.profitFactor === null ? (s.wins ? "no losses" : "—") : s.profitFactor.toFixed(2)} sub="gross wins ÷ gross losses" />
            <Stat label="Day win %" value={s.dayWinPct === null ? "—" : `${s.dayWinPct}%`} sub={`${s.days.length} trading day${s.days.length === 1 ? "" : "s"} · ${s.dayWins} up · ${s.dayLosses} down`}>
              <SplitArc wins={s.dayWins} flat={s.dayFlat} losses={s.dayLosses} />
            </Stat>
            <Stat label="Avg win / avg loss" value={s.winLoss === null ? "—" : s.winLoss.toFixed(2)} sub={`${money(s.avgWin, { cents: true })} win · ${money(s.avgLoss, { cents: true })} loss`} />
          </div>

          <div className="grid grid-cols-1 gap-3 lg:grid-cols-3">
            <div className="card p-4">
              <div className="flex items-baseline justify-between">
                <h3 className="font-bold text-accent">Edge score</h3>
                <span className="text-xs text-muted">0–100</span>
              </div>
              {s.score ? (
                <>
                  <div className="h-52 w-full">
                    <ResponsiveContainer width="100%" height="100%">
                      <RadarChart data={s.score.axes} outerRadius="68%">
                        <PolarGrid stroke="var(--border)" />
                        <PolarAngleAxis dataKey="name" tick={{ fill: "var(--ink-2)", fontSize: 11 }} />
                        <PolarRadiusAxis domain={[0, 100]} tick={false} axisLine={false} />
                        <Radar dataKey="value" stroke="var(--spot)" strokeWidth={2} fill="var(--spot)" fillOpacity={0.22} dot={{ r: 4, fill: "var(--spot)", stroke: "var(--surface)", strokeWidth: 2 }} isAnimationActive={false} />
                        <Tooltip {...tip} formatter={(v) => [`${v} / 100`, "Score"]} />
                      </RadarChart>
                    </ResponsiveContainer>
                  </div>
                  <dl className="mb-3 grid grid-cols-2 gap-x-4 gap-y-1 text-xs">
                    {s.score.axes.map((a) => (
                      <div key={a.name} className="flex justify-between gap-2">
                        <dt className="text-ink-2">{a.name}</dt>
                        <dd className="font-semibold tabular-nums">{a.value}</dd>
                      </div>
                    ))}
                  </dl>
                  <div className="text-4xl font-bold">{s.score.total}</div>
                  <div className="relative mt-2 h-2 rounded-full bg-border">
                    <div className="h-2 rounded-full bg-spot" style={{ width: `${s.score.total}%` }} />
                  </div>
                  <div className="mt-1 flex justify-between text-xs text-muted">
                    <span>0</span>
                    <span>100</span>
                  </div>
                </>
              ) : (
                <div className="py-8 text-sm text-muted">Needs at least 5 won or lost trades in this period.</div>
              )}
            </div>

            <div className="card p-4">
              <h3 className="mb-2 font-bold text-accent">Running net P/L</h3>
              <div className="h-64 w-full">
                <ResponsiveContainer width="100%" height="100%">
                  <AreaChart data={s.days} margin={{ top: 8, right: 8, bottom: 4, left: 4 }}>
                    <XAxis dataKey="date" tickFormatter={shortDate} tick={tick} tickLine={false} axisLine={{ stroke: "var(--axis)" }} minTickGap={28} />
                    <YAxis tickFormatter={compact} tick={tick} tickLine={false} axisLine={false} width={52} />
                    <ReferenceLine y={0} stroke="var(--axis)" />
                    <Tooltip {...tip} labelFormatter={(d) => longDate(String(d))} formatter={(v) => [money(Number(v), { sign: true }), "Total so far"]} />
                    <Area type="monotone" dataKey="cum" stroke="var(--spot)" strokeWidth={2} fill="var(--spot)" fillOpacity={0.12} dot={s.days.length <= 40 ? { r: 3, fill: "var(--spot)", stroke: "var(--surface)", strokeWidth: 1 } : false} activeDot={{ r: 5 }} isAnimationActive={false} />
                  </AreaChart>
                </ResponsiveContainer>
              </div>
            </div>

            <div className="card p-4">
              <h3 className="mb-2 font-bold text-accent">Net daily P/L</h3>
              <div className="h-64 w-full">
                <ResponsiveContainer width="100%" height="100%">
                  <BarChart data={s.days} margin={{ top: 8, right: 8, bottom: 4, left: 4 }}>
                    <XAxis dataKey="date" tickFormatter={shortDate} tick={tick} tickLine={false} axisLine={{ stroke: "var(--axis)" }} minTickGap={28} />
                    <YAxis tickFormatter={compact} tick={tick} tickLine={false} axisLine={false} width={52} />
                    <ReferenceLine y={0} stroke="var(--axis)" />
                    <Tooltip cursor={{ fill: "var(--surface-2)" }} {...tip} labelFormatter={(d) => longDate(String(d))} formatter={(v, _n, item) => [`${money(Number(v), { sign: true })} · ${item.payload.trades} trade${item.payload.trades === 1 ? "" : "s"}`, "P/L"]} />
                    <Bar dataKey="pl" radius={[4, 4, 0, 0]} maxBarSize={28} isAnimationActive={false}>
                      {s.days.map((d) => (
                        <Cell key={d.date} fill={d.pl >= 0 ? "var(--gain)" : "var(--loss)"} />
                      ))}
                    </Bar>
                  </BarChart>
                </ResponsiveContainer>
              </div>
            </div>
          </div>

          <div className="grid grid-cols-1 gap-3 lg:grid-cols-3">
            <div className="card p-4">
              <div className="mb-2 flex items-baseline justify-between">
                <h3 className="font-bold text-accent">{showAll ? "All trades" : "Recent trades"}</h3>
                {shown.length > 10 && (
                  <button onClick={() => setShowAll(!showAll)} className="text-xs text-spot underline">
                    {showAll ? "Show 10" : `View all ${shown.length}`}
                  </button>
                )}
              </div>
              <div className={showAll ? "max-h-[28rem] overflow-y-auto" : ""}>
                <table className="w-full text-sm">
                  <thead className="text-left text-xs uppercase text-muted">
                    <tr>
                      <th className="py-1 font-normal">Date</th>
                      <th className="py-1 font-normal">Symbol</th>
                      <th className="py-1 font-normal">Side</th>
                      <th className="py-1 text-right font-normal">Net P/L</th>
                    </tr>
                  </thead>
                  <tbody>
                    {list.map((t) => (
                      <tr key={t.id} className="border-t border-border/50">
                        <td className="whitespace-nowrap py-1.5">{shortDate(t.date)}</td>
                        <td className="py-1.5">{t.symbol}</td>
                        <td className="py-1.5">
                          <span className="rounded border border-border px-1.5 py-0.5 text-xs uppercase text-ink-2">{t.side}</span>
                        </td>
                        <td className={`py-1.5 text-right font-semibold ${plClass(t.pl)}`}>{money(t.pl, { sign: true, cents: true })}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>

            <div className="card p-4 lg:col-span-2">
              <div className="mb-3 flex flex-wrap items-center gap-2">
                <button onClick={() => moveMonth(-1)} aria-label="Previous month" className="rounded-lg border border-border px-2.5 py-1 text-sm">
                  ‹
                </button>
                <h3 className="min-w-36 text-center font-bold">{new Date(`${month}-15T12:00:00Z`).toLocaleDateString("en-US", { month: "long", year: "numeric", timeZone: "UTC" })}</h3>
                <button onClick={() => moveMonth(1)} aria-label="Next month" className="rounded-lg border border-border px-2.5 py-1 text-sm">
                  ›
                </button>
                <span className={`text-sm font-semibold ${plClass(monthPl)}`}>{money(monthPl, { sign: true })}</span>
                {month !== today.slice(0, 7) && (
                  <button onClick={() => setMonth(today.slice(0, 7))} className="ml-auto text-xs text-spot underline">
                    This month
                  </button>
                )}
              </div>
              <div className="grid grid-cols-[repeat(7,minmax(0,1fr))_minmax(0,1.15fr)] gap-1 text-xs">
                {["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Week"].map((d) => (
                  <div key={d} className="pb-1 text-center text-muted">
                    {d}
                  </div>
                ))}
                {grid.map((w, wi) => [
                  ...w.cells.map((c, ci) =>
                    !c ? (
                      <div key={`${wi}-${ci}`} />
                    ) : (
                      <div
                        key={c.date}
                        title={c.day ? `${longDate(c.date)}: ${money(c.day.pl, { sign: true, cents: true })}, ${c.day.trades} trade${c.day.trades === 1 ? "" : "s"}, ${c.day.wins} won` : longDate(c.date)}
                        className={`min-h-16 rounded-lg border p-1 md:min-h-20 md:p-1.5 ${c.date === today ? "border-spot" : "border-border/60"} ${c.day ? (c.day.pl > 0 ? "bg-gain/15" : c.day.pl < 0 ? "bg-loss/15" : "bg-surface-2") : ""}`}
                      >
                        <div className="text-right text-muted">{Number(c.date.slice(8))}</div>
                        {c.day && (
                          <>
                            <div className={`whitespace-nowrap text-[10px] font-bold md:text-xs ${plClass(c.day.pl)}`}>{compact(c.day.pl)}</div>
                            <div className="hidden text-ink-2 md:block">
                              {c.day.trades} trade{c.day.trades === 1 ? "" : "s"} · {Math.round((c.day.wins / c.day.trades) * 100)}%
                            </div>
                          </>
                        )}
                      </div>
                    ),
                  ),
                  <div key={`w${wi}`} className="min-h-16 rounded-lg bg-surface-2 p-1 md:min-h-20 md:p-1.5">
                    <div className="whitespace-nowrap text-muted">
                      <span className="md:hidden">Wk</span>
                      <span className="hidden md:inline">Week</span> {wi + 1}
                    </div>
                    <div className={`whitespace-nowrap text-[10px] font-bold md:text-xs ${plClass(w.pl)}`}>{w.traded ? compact(w.pl) : "—"}</div>
                    <div className="hidden text-ink-2 md:block">
                      {w.traded} day{w.traded === 1 ? "" : "s"}
                    </div>
                  </div>,
                ])}
              </div>
            </div>
          </div>
          <p className="text-xs text-muted">
            A trade is one entry, from its opening order until all of it is closed or expired, net of fees, dated the day its last piece closed. Edge score is this
            site&apos;s own 0–100 rating: the average of six parts, each scored 0–100 against a fixed bar (0 is a real score, not missing data). Win % (60% = 100), profit factor (2.5 = 100), average win ÷ average
            loss (2.5 = 100), recovery (net ÷ largest drop from a high; 3.5 = 100, 0 when the net is a loss), day win % (60% = 100) and consistency (how little the profit depends on the single
            best day).
          </p>
        </>
      )}
    </section>
  );
}
