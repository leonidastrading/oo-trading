"use client";

import { useEffect, useState } from "react";
import { CartesianGrid, ComposedChart, Legend, Line, ReferenceLine, ResponsiveContainer, Scatter, Tooltip, XAxis, YAxis } from "recharts";
import type { MirrorPnl, PnlPoint } from "@/lib/mirror/engine";
import { money, plClass } from "./format";

const timeET = (ms: number) => new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", hour: "numeric", minute: "2-digit" }).format(new Date(ms));
const compact = (v: number) => (Math.abs(v) >= 1000 ? `${v < 0 ? "−" : ""}$${(Math.abs(v) / 1000).toFixed(1)}k` : money(v));
/** The curve's value at time t (the last point at or before it). */
const at = (curve: PnlPoint[], t: number) => {
  let v = curve[0]?.pl ?? 0;
  for (const p of curve) if (p.t <= t) v = p.pl;
  return v;
};

function Tile({ label, v, note }: { label: string; v: number | null; note?: string }) {
  return (
    <div className="rounded-lg bg-surface-2 p-2">
      <div className="text-xs uppercase tracking-wide text-muted">{label}</div>
      <div className={`text-lg font-bold ${v === null ? "text-muted" : plClass(v)}`}>{v === null ? "—" : money(v, { sign: true })}</div>
      {note && <div className="text-xs text-muted">{note}</div>}
    </div>
  );
}

/** Today's equity curves (her account vs. the mirror's trades) with every trade marked, plus today / week P/L. */
export function MirrorPnlCard() {
  const [d, setD] = useState<MirrorPnl | null>(null);
  const [err, setErr] = useState<string | null>(null);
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
  }, []);
  if (err) return <div className="text-sm text-loss">{err}</div>;
  if (!d) return <div className="text-sm text-muted">Loading P/L…</div>;

  const kindNote = d.kind === "dry" ? "dry-run trades" : "live trades";
  const myMarks = d.mine.trades.map((t) => ({ t: t.at, y: at(d.mine.curve, t.at), buy: t.side === "BUY", text: `${t.side} ${t.shares} ${t.symbol} @ ${t.price}` }));
  const herMarks = d.her.fills.map((f) => ({ t: f.at, y: at(d.her.curve, f.at), buy: f.side.toLowerCase() !== "sell", text: `${f.side} ${f.qty} ${f.symbol} @ ${f.price}` }));
  const hasChart = d.mine.curve.length > 1 || d.her.curve.length > 1;
  const triangle = (color: string) =>
    function Mark(p: { cx?: number; cy?: number; payload?: { buy: boolean } }) {
      const { cx = 0, cy = 0 } = p;
      const up = p.payload?.buy ?? true;
      return <path d={up ? `M${cx},${cy - 7} L${cx - 6},${cy + 4} L${cx + 6},${cy + 4} Z` : `M${cx},${cy + 7} L${cx - 6},${cy - 4} L${cx + 6},${cy - 4} Z`} fill={color} stroke="var(--surface)" strokeWidth={1} />;
    };

  return (
    <div className="space-y-3">
      <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
        <Tile label="Her today" v={d.her.today} note="her whole Alpaca account" />
        <Tile label="Her this week" v={d.her.week} note="since Monday" />
        <Tile label="Me today" v={d.mine.today} note={`mirror ${kindNote}`} />
        <Tile label="Me this week" v={d.mine.week} note="since Monday" />
      </div>
      {d.her.error && <div className="text-xs text-loss">Her P/L: {d.her.error}</div>}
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
              <Line data={d.her.curve} dataKey="pl" name="Her P/L" stroke="#a78bfa" strokeWidth={2} dot={false} isAnimationActive={false} />
              <Line data={d.mine.curve} dataKey="pl" name="My P/L" stroke="#38bdf8" strokeWidth={2} dot={false} isAnimationActive={false} />
              <Scatter data={herMarks} dataKey="y" name="Her trades" fill="#a78bfa" shape={triangle("#a78bfa")} isAnimationActive={false} />
              <Scatter data={myMarks} dataKey="y" name="My trades" fill="#38bdf8" shape={triangle("#38bdf8")} isAnimationActive={false} />
            </ComposedChart>
          </ResponsiveContainer>
        </div>
      ) : (
        <div className="text-sm text-muted">No curve yet today: it fills in once a minute while the market is open and there are trades or positions.</div>
      )}
      <div className="grid gap-3 sm:grid-cols-2 text-xs">
        <div>
          <div className="mb-1 font-semibold text-ink-2">Her trades today ({herMarks.length})</div>
          {herMarks.length ? (
            <ul className="space-y-0.5">
              {herMarks.map((m, i) => (
                <li key={i}>
                  <span className="text-muted">{timeET(m.t)}</span> <span className={m.buy ? "text-gain" : "text-loss"}>{m.text}</span>
                </li>
              ))}
            </ul>
          ) : (
            <div className="text-muted">None</div>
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
                  <span className="text-muted">{timeET(m.t)}</span> <span className={m.buy ? "text-gain" : "text-loss"}>{m.text}</span>
                </li>
              ))}
            </ul>
          ) : (
            <div className="text-muted">None</div>
          )}
          <div className="mt-1 text-muted">Prices are the quote when sent (ask for buys, bid for sells), so actual fills may differ by a few cents.</div>
        </div>
      </div>
    </div>
  );
}
