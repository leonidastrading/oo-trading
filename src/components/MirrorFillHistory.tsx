"use client";

import { useEffect, useMemo, useState } from "react";
import { HOP_STEPS, type FillDay } from "@/lib/mirror/logic";
import { money } from "./format";

const dayLabel = (d: string) => new Date(`${d}T12:00:00Z`).toLocaleDateString("en-US", { weekday: "short", month: "short", day: "numeric", year: "numeric", timeZone: "UTC" });
const cents = (c: number | null) => (c === null ? "—" : `${c > 0 ? "+" : ""}${c.toFixed(2)}¢`);
const costCls = (v: number | null) => (v === null ? "text-muted" : v > 0 ? "text-loss" : v < 0 ? "text-gain" : "");

/** My fills vs hers, one row per day and account copied from (the A-book), newest first. */
export function MirrorFillHistory() {
  const [days, setDays] = useState<FillDay[] | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [kind, setKind] = useState<"live" | "dry" | "all">("live");
  useEffect(() => {
    // Today's row is saved by the P/L view as it refreshes: reload it every minute (Redis only, no broker calls).
    const load = () =>
      fetch("/api/mirror/history", { cache: "no-store" })
        .then((r) => r.json())
        .then((j: { days?: FillDay[] }) => {
          setDays(j.days ?? []);
          setErr(null);
        })
        .catch(() => setErr("Couldn't load the fill history"));
    load();
    const id = setInterval(load, 60_000);
    return () => clearInterval(id);
  }, []);
  const rows = useMemo(() => (days ?? []).filter((d) => kind === "all" || d.dry === (kind === "dry")), [days, kind]);
  // Totals per account copied from.
  const totals = useMemo(() => {
    const m = new Map<string, { trades: number; shares: number; matchedShares: number; slippage: number; days: number }>();
    for (const d of rows) {
      const k = `${d.account}${kind === "all" ? (d.dry ? " (dry run)" : " (live)") : ""}`;
      const t = m.get(k) ?? { trades: 0, shares: 0, matchedShares: 0, slippage: 0, days: 0 };
      t.trades += d.trades;
      t.shares += d.shares;
      t.matchedShares += d.matchedShares;
      t.slippage += d.slippage;
      t.days++;
      m.set(k, t);
    }
    return [...m.entries()];
  }, [rows, kind]);
  const csv = () => {
    const head = ["date", "copied_from", "mode", "trades", "my_shares", "matched_trades", "slippage_usd", "cents_per_share", "worst_trade_usd", "avg_delay_s", "median_delay_s", "max_delay_s", "catch_ups", "estimated"];
    const lines = rows.map((d) => [d.date, d.account, d.dry ? "dry_run" : "live", d.trades, d.shares, d.matched, d.slippage, d.centsPerShare ?? "", d.worst ?? "", d.avgDelaySec ?? "", d.medianDelaySec ?? "", d.maxDelaySec ?? "", d.catchUps ?? "", d.estimated ? "yes" : ""].join(","));
    const url = URL.createObjectURL(new Blob([[head.join(","), ...lines].join("\n")], { type: "text/csv" }));
    const a = Object.assign(document.createElement("a"), { href: url, download: `mirror-fills-by-day-${kind}.csv` });
    a.click();
    URL.revokeObjectURL(url);
  };
  return (
    <section className="card space-y-3 p-4">
      <div className="flex flex-wrap items-center gap-2">
        <h2 className="text-base font-semibold">Fills by day: A-book&apos;s vs mine</h2>
        <div className="ml-auto flex overflow-hidden rounded-lg border border-border text-xs">
          {(["live", "dry", "all"] as const).map((k) => (
            <button key={k} onClick={() => setKind(k)} className={`px-2.5 py-1 ${kind === k ? "bg-accent text-page" : "text-ink-2"}`}>
              {k === "live" ? "Live" : k === "dry" ? "Dry run" : "All"}
            </button>
          ))}
        </div>
        <button onClick={csv} disabled={!rows.length} className="rounded-lg border border-border px-2 py-1 text-xs disabled:opacity-50">
          Download CSV
        </button>
      </div>
      {err && <div className="text-sm text-loss">{err}</div>}
      {!days && !err && <div className="text-sm text-muted">Loading…</div>}
      {days && !rows.length && <div className="text-sm text-muted">No {kind === "all" ? "" : kind === "dry" ? "dry-run " : "live "}mirror trades yet.</div>}
      {rows.length > 0 && (
        <>
          <div className="flex flex-wrap gap-2">
            {totals.map(([acct, t]) => (
              <div key={acct} className="rounded-lg border border-border px-3 py-2 text-xs">
                <div className="text-muted">Copied from {acct}</div>
                <div>
                  <b className={`text-sm ${costCls(t.slippage)}`}>{money(Math.round(t.slippage * 100) / 100, { sign: true, cents: true })}</b>{" "}
                  <span className="text-muted">
                    {t.matchedShares ? `${cents(Math.round((t.slippage / t.matchedShares) * 10000) / 100)}/sh · ` : ""}
                    {t.trades} trade{t.trades === 1 ? "" : "s"} · {t.shares.toLocaleString("en-US")} sh · {t.days} day{t.days === 1 ? "" : "s"}
                  </span>
                </div>
              </div>
            ))}
          </div>
          <div className="overflow-x-auto">
            <table className="w-full text-xs">
              <thead className="text-left text-muted">
                <tr>
                  <th className="py-1 pr-2 font-normal">Day</th>
                  <th className="py-1 pr-2 font-normal">Copied from</th>
                  {kind === "all" && <th className="py-1 pr-2 font-normal">Mode</th>}
                  <th className="py-1 pr-2 text-right font-normal">Trades</th>
                  <th className="py-1 pr-2 text-right font-normal">My shares</th>
                  <th className="py-1 pr-2 text-right font-normal" title="half my trades went out faster than this after A-book fill">Median delay</th>
                  <th className="py-1 pr-2 text-right font-normal">Max delay</th>
                  <th className="py-1 pr-2 text-right font-normal">Mine − A-book&apos;s /sh</th>
                  <th className="py-1 pr-2 text-right font-normal">Worst trade</th>
                  <th className="py-1 text-right font-normal">Slippage</th>
                </tr>
              </thead>
              <tbody>
                {rows.map((d) => (
                  <tr key={`${d.date}|${d.account}|${d.dry}`} className="border-t border-border/50">
                    <td className="whitespace-nowrap py-1 pr-2">{dayLabel(d.date)}</td>
                    <td className={`whitespace-nowrap py-1 pr-2 ${d.account.startsWith("Live") ? "font-semibold" : ""}`}>{d.account}</td>
                    {kind === "all" && <td className="py-1 pr-2 text-muted">{d.dry ? "dry run" : "live"}</td>}
                    <td className="py-1 pr-2 text-right">
                      {d.trades}
                      {d.matched < d.trades && <span className="text-muted" title="trades without A-book fill price (corrections, or A-book fill not found): not in the slippage"> ({d.matched} matched)</span>}
                      {!!d.catchUps && <span className="text-muted" title="catch-up trades by the minute check: not timed"> · {d.catchUps} catch-up</span>}
                    </td>
                    <td className="py-1 pr-2 text-right">{d.shares.toLocaleString("en-US")}</td>
                    <td className="py-1 pr-2 text-right">{(d.medianDelaySec ?? d.avgDelaySec) === null ? "—" : `${d.medianDelaySec ?? d.avgDelaySec}s`}</td>
                    <td className="py-1 pr-2 text-right">{d.maxDelaySec === null ? "—" : `${d.maxDelaySec}s`}</td>
                    <td className={`py-1 pr-2 text-right ${costCls(d.centsPerShare)}`}>{cents(d.centsPerShare)}</td>
                    <td className={`py-1 pr-2 text-right ${costCls(d.worst)}`}>{d.worst === null ? "—" : money(d.worst, { sign: true, cents: true })}</td>
                    <td className={`py-1 text-right font-semibold ${costCls(d.slippage)}`}>
                      {d.matched ? `${d.estimated ? "≈ " : ""}${money(d.slippage, { sign: true, cents: true })}` : "—"}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {rows.some((d) => d.hopTrades) && (
            <div className="overflow-x-auto">
              <div className="mb-1 mt-2 text-xs font-semibold text-ink-2">Where the time goes (median per step)</div>
              <table className="w-full text-xs">
                <thead className="text-left text-muted">
                  <tr>
                    <th className="py-1 pr-2 font-normal">Day</th>
                    <th className="py-1 pr-2 font-normal">Copied from</th>
                    <th className="py-1 pr-2 text-right font-normal">Timed</th>
                    {HOP_STEPS.map((h) => (
                      <th key={h.key} className="py-1 pr-2 text-right font-normal" title={h.tip}>
                        {h.label}
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {rows
                    .filter((d) => d.hopTrades)
                    .map((d) => {
                      const worst = Math.max(...HOP_STEPS.map((h) => d.hops?.[h.key] ?? 0));
                      return (
                        <tr key={`${d.date}|${d.account}|${d.dry}`} className="border-t border-border/50">
                          <td className="whitespace-nowrap py-1 pr-2">{dayLabel(d.date)}</td>
                          <td className="whitespace-nowrap py-1 pr-2">{d.account}</td>
                          <td className="py-1 pr-2 text-right">{d.hopTrades}</td>
                          {HOP_STEPS.map((h) => {
                            const v = d.hops?.[h.key];
                            return (
                              <td key={h.key} className={`py-1 pr-2 text-right ${v !== undefined && v === worst && v > 0 ? "font-semibold text-warn" : ""}`}>
                                {v === undefined ? "—" : Math.abs(v) >= 1000 ? `${(v / 1000).toFixed(1)} s` : `${v} ms`}
                              </td>
                            );
                          })}
                        </tr>
                      );
                    })}
                </tbody>
              </table>
              <div className="mt-1 text-xs text-muted">
                Median milliseconds for each step, from the A-book fill to my Schwab fill; the slowest step is highlighted. Timing is
                recorded from Dec 14 on. Railway, Vercel, Alpaca and Schwab clocks can differ by a few ms; Schwab&apos;s fill time is to the second.
              </div>
            </div>
          )}
          <div className="text-xs text-muted">
            Each of my fills vs the fill of the A-book&apos;s that triggered it: my price − A-book&apos;s × my shares, added up per day. + = it cost me
            (I bought higher or sold lower than the A-book did), − = I got a better price. Delay = A-book fill to my order, for trades answering a fill of the A-book&apos;s; catch-ups (the minute check fixing a
            position) aren&rsquo;t timed. &ldquo;Copied
            from&rdquo; is the A-book Alpaca account at the time; trades from before accounts were recorded were all the A-book paper
            account. ≈ = estimated: a day the fills table never priced (from the quote when my order was sent), or trades in the opposite ETF.
          </div>
        </>
      )}
    </section>
  );
}
