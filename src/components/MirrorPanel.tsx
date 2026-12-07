"use client";

import { useCallback, useEffect, useState } from "react";
import type { MirrorView } from "@/lib/mirror/engine";
import { LEG_KEYS, legSymbol, type LegKey } from "@/lib/mirror/logic";
import { formatDateTimeET } from "@/lib/time";
import { usePref } from "./usePref";

const MODE_LABEL: Record<string, string> = { dry_run: "Dry run", approve: "Approve each", auto: "Auto" };
const LEG_HELP: Record<LegKey, string> = {
  "TQQQ+": "her long TQQQ → my SQQQ",
  "TQQQ-": "her short TQQQ → my TQQQ",
  "SQQQ+": "her long SQQQ → my TQQQ",
  "SQQQ-": "her short SQQQ → my SQQQ",
};
const inputCls = "w-full rounded-lg border border-border bg-surface-2 px-2.5 py-1.5 text-sm text-ink";
const qty = (v: number | undefined | null) => (v === undefined || v === null ? "—" : v > 0 ? `long ${v}` : v < 0 ? `short ${-v}` : "0");

async function act(body: Record<string, unknown>) {
  const r = await fetch("/api/mirror/action", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  return (await r.json().catch(() => ({ ok: false, error: `HTTP ${r.status}` }))) as { ok: boolean; error?: string };
}

/** Inverse mirror dashboard: refreshes every 15 seconds; works on a phone. */
export function MirrorPanel() {
  const [v, setV] = useState<MirrorView | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [msg, setMsg] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [legDraft, setLegDraft] = useState<Record<string, string> | null>(null);
  const [collapsed, setCollapsed] = usePref<boolean>("stocks.collapsed.mirror", false, (x) => typeof x === "boolean");
  const load = useCallback(
    () =>
      fetch("/api/mirror/state", { cache: "no-store" })
        .then((r) => r.json())
        .then((j: MirrorView) => {
          setV(j);
          setErr(null);
        })
        .catch(() => setErr("Couldn't load the mirror")),
    [],
  );
  useEffect(() => {
    if (collapsed) return;
    void load();
    const t = setInterval(() => void load(), 15_000);
    return () => clearInterval(t);
  }, [collapsed, load]);
  const run = async (body: Record<string, unknown>, done: string) => {
    setBusy(true);
    setMsg(null);
    const r = await act(body);
    setMsg(r.ok ? done : (r.error ?? "Failed"));
    setBusy(false);
    void load();
  };
  const setMode = (mode: string) => {
    if (mode === "auto" && !confirm("Auto places REAL orders in your Schwab account as soon as she trades. Switch to Auto?")) return;
    if (mode === "approve" && !confirm("Approve mode queues REAL orders for you to approve. Switch to Approve?")) return;
    void run({ action: "mode", mode }, `Mode: ${MODE_LABEL[mode]}`);
  };
  return (
    <section className="card space-y-3 p-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="font-bold text-accent">
          Inverse mirror (TQQQ / SQQQ)
          <button type="button" onClick={() => setCollapsed(!collapsed)} className="ml-2 rounded-md border border-border px-2 py-0.5 align-middle text-xs font-normal text-ink-2">
            {collapsed ? "▸ Show" : "▾ Hide"}
          </button>
        </h2>
        {v && !collapsed && (
          <span className="text-xs text-muted">
            {v.lastPollAt ? `last check ${formatDateTimeET(v.lastPollAt)}` : "not run yet"} · market {v.session}
          </span>
        )}
      </div>
      {!collapsed && (
        <>
          {err && <div className="text-sm text-loss">{err}</div>}
          {!v && !err && <div className="text-sm text-muted">Loading…</div>}
          {v && (
            <>
              {v.configError && <div className="rounded-lg border border-loss/60 bg-loss/10 p-2 text-sm text-loss">Not running: {v.configError}</div>}
              {!v.configError && !v.enabled && <div className="rounded-lg border border-warn/60 bg-warn/10 p-2 text-sm text-warn">MIRROR_ENABLED is false: nothing is watched or placed.</div>}
              <div className={`rounded-lg p-2 text-sm ${v.schwab.connected ? "bg-surface-2 text-ink-2" : "border border-loss/60 bg-loss/10 text-loss"}`}>
                Schwab: {v.schwab.message}
                {!v.liveSwitch && <span className="text-warn"> · server live switch (STOCK_LIVE_TRADING) is off: real orders are blocked</span>}
              </div>

              <div className="flex flex-wrap items-center gap-2">
                <span className="text-xs text-ink-2">Mode{v.modeSource === "env" ? " (from MIRROR_MODE)" : ""}:</span>
                {(["dry_run", "approve", "auto"] as const).map((m) => (
                  <button
                    key={m}
                    disabled={busy}
                    onClick={() => v.mode !== m && setMode(m)}
                    className={`rounded-lg px-3 py-1.5 text-sm font-semibold ${v.mode === m ? (m === "auto" ? "bg-loss text-page" : m === "approve" ? "bg-warn text-page" : "bg-accent text-page") : "border border-border text-ink-2"}`}
                  >
                    {MODE_LABEL[m]}
                  </button>
                ))}
                <span className="text-xs text-muted">
                  {v.sizing} · {v.caps} · today {v.ordersToday}
                  {v.maxOrdersPerDay !== null ? `/${v.maxOrdersPerDay}` : ""} orders
                </span>
              </div>
              {msg && <div className="text-xs text-ink-2">{msg}</div>}

              {v.pending.length > 0 && (
                <div className="space-y-2 rounded-lg border border-warn/60 p-2">
                  <div className="text-sm font-semibold text-warn">Waiting for your approval</div>
                  {v.pending.map((p) => (
                    <div key={p.id} className="flex flex-wrap items-center justify-between gap-2 text-sm">
                      <span>
                        <b>
                          {p.intent.side} {p.intent.shares ? `${p.intent.shares} ` : ""}
                          {p.intent.symbol}
                        </b>{" "}
                        <span className="text-xs text-muted">
                          leg {p.intent.leg} · {p.intent.why} · expires {new Date(p.expiresAt).toLocaleTimeString("en-US", { timeZone: "America/New_York", hour: "2-digit", minute: "2-digit", hour12: false })} ET
                        </span>
                      </span>
                      <span className="flex gap-2">
                        <button
                          disabled={busy}
                          className="rounded-lg bg-gain px-3 py-1.5 text-sm font-semibold text-page"
                          onClick={() => confirm(`Place ${p.intent.side} ${p.intent.symbol} in your Schwab account now?`) && void run({ action: "approve", id: p.id }, "Approved")}
                        >
                          Approve
                        </button>
                        <button disabled={busy} className="rounded-lg border border-border px-3 py-1.5 text-sm" onClick={() => void run({ action: "reject", id: p.id }, "Rejected")}>
                          Reject
                        </button>
                      </span>
                    </div>
                  ))}
                </div>
              )}

              <div className="grid gap-3 sm:grid-cols-3">
                <div className="rounded-lg bg-surface-2 p-2 text-sm">
                  <div className="text-xs uppercase tracking-wide text-muted">Her account (Alpaca paper)</div>
                  {v.herError && <div className="text-xs text-loss">{v.herError}</div>}
                  <div>TQQQ: {qty((v.herLive ?? v.her)?.TQQQ)}</div>
                  <div>SQQQ: {qty((v.herLive ?? v.her)?.SQQQ)}</div>
                </div>
                <div className="rounded-lg bg-surface-2 p-2 text-sm">
                  <div className="text-xs uppercase tracking-wide text-muted">My Schwab</div>
                  {v.mineError && <div className="text-xs text-loss">{v.mineError}</div>}
                  {(["TQQQ", "SQQQ"] as const).map((s) => {
                    const h = v.mine?.find((m) => m.symbol === s);
                    return (
                      <div key={s}>
                        {s}: {v.mine ? (h ? `${h.qty} sh @ ${h.avgPrice}` : "0") : "—"}
                      </div>
                    );
                  })}
                </div>
                <div className="rounded-lg bg-surface-2 p-2 text-sm">
                  <div className="text-xs uppercase tracking-wide text-muted">Mirror legs (shares it opened)</div>
                  {LEG_KEYS.map((k) => (
                    <div key={k} className="flex items-center justify-between gap-2">
                      <span title={LEG_HELP[k]}>
                        {k} <span className="text-xs text-muted">({legSymbol(k)})</span>
                      </span>
                      {legDraft ? (
                        <input className={`${inputCls} w-20`} inputMode="numeric" value={legDraft[k] ?? ""} onChange={(e) => setLegDraft({ ...legDraft, [k]: e.target.value })} />
                      ) : (
                        <b>{v.legs[k]}</b>
                      )}
                    </div>
                  ))}
                  <div className="mt-1 flex gap-2">
                    {legDraft ? (
                      <>
                        <button
                          disabled={busy}
                          className="rounded-lg bg-accent px-2 py-1 text-xs font-semibold text-page"
                          onClick={() => {
                            const legs = Object.fromEntries(LEG_KEYS.map((k) => [k, Number(legDraft[k])]));
                            void run({ action: "legs", legs }, "Leg shares saved").then(() => setLegDraft(null));
                          }}
                        >
                          Save
                        </button>
                        <button className="rounded-lg border border-border px-2 py-1 text-xs" onClick={() => setLegDraft(null)}>
                          Cancel
                        </button>
                      </>
                    ) : (
                      <button className="text-xs text-accent underline" onClick={() => setLegDraft(Object.fromEntries(LEG_KEYS.map((k) => [k, String(v.legs[k])])))}>
                        Correct the counts
                      </button>
                    )}
                  </div>
                </div>
              </div>

              <details className="text-xs" open>
                <summary className="cursor-pointer text-ink-2">Log ({v.log.length})</summary>
                <ul className="mt-1 max-h-72 space-y-0.5 overflow-y-auto">
                  {v.log.map((l, i) => (
                    <li key={i} className={l.level === "error" ? "text-loss" : l.level === "warn" ? "text-warn" : l.level === "trade" ? "text-ink" : "text-ink-2"}>
                      <span className="text-muted">{formatDateTimeET(l.at)}</span> {l.text}
                    </li>
                  ))}
                  {!v.log.length && <li className="text-muted">Nothing yet.</li>}
                </ul>
              </details>
              <p className="text-xs text-muted">
                Her long TQQQ → I buy SQQQ; her short TQQQ → I buy TQQQ (and the same with SQQQ). When she reduces, the mirror sells the same fraction of the
                shares it bought for that leg, never more than Schwab says I hold, and never my other TQQQ/SQQQ shares. Runs within seconds of her fill when the Railway listener is up; the every-minute check is the backup.
              </p>
            </>
          )}
        </>
      )}
    </section>
  );
}
