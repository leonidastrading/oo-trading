"use client";

import { useCallback, useEffect, useState } from "react";
import type { MirrorView } from "@/lib/mirror/engine";
import { legTarget, type DayTrades, type Universe } from "@/lib/mirror/logic";
import { MirrorPnlCard } from "./MirrorPnlCard";
import { money, plClass } from "./format";
import { formatDateTimeET } from "@/lib/time";
import { usePref } from "./usePref";

const MODE_LABEL: Record<string, string> = { dry_run: "Dry run", approve: "Approve each", auto: "Auto" };
const inputCls = "rounded-lg border border-border bg-surface-2 px-2.5 py-1.5 text-sm text-ink";
const qty = (v: number | undefined | null) => (v === undefined || v === null ? "—" : v > 0 ? `+${v}` : v < 0 ? `−${-v}` : "0");

async function act(body: Record<string, unknown>) {
  const r = await fetch("/api/mirror/action", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  return (await r.json().catch(() => ({ ok: false, error: `HTTP ${r.status}` }))) as { ok: boolean; error?: string };
}

/** "09:30" -> "9:30 AM". */
const hm12 = (x: string) => new Date(`2000-01-01T${x}:00`).toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" });

/** Inverse mirror dashboard: refreshes every 15 seconds; works on a phone. */
export function MirrorPanel() {
  const [v, setV] = useState<MirrorView | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [msg, setMsg] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [legDraft, setLegDraft] = useState<Record<string, string> | null>(null);
  const [sizeDraft, setSizeDraft] = useState<{ mode: "one" | "shares" | "multiplier" | "env"; shares: string; multiplier: string } | null>(null);
  const [newTicker, setNewTicker] = useState("");
  const [windowDraft, setWindowDraft] = useState<{ from: string; to: string } | null>(null);
  const [capDraft, setCapDraft] = useState<{ order: string; position: string } | null>(null);
  const [flattenEverything, setFlattenEverything] = useState(false);
  const [showSettings, setShowSettings] = usePref<boolean>("stocks.mirror.showSettings", true, (x) => typeof x === "boolean");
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
    const t = setInterval(() => void load(), 5_000);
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
  const setDirection = async (direction: "invert" | "copy" | "paused") => {
    if (!v) return;
    if (direction === "copy" && !confirm("Copy A-book trades: A-book long X → I buy X; A-book short X → I short X. Switch to Copy?")) return;
    if (direction === "invert" && v.direction !== "invert" && !confirm("Invert A-book trades: A-book long X → I short X; A-book short X → I buy X. Switch to Invert?")) return;
    setBusy(true);
    setMsg(null);
    let r = (await act({ action: "direction", direction })) as { ok: boolean; error?: string; legsOpen?: boolean };
    if (!r.ok && r.legsOpen) {
      if (confirm(`${r.error}.\n\nSwitch anyway? Those shares stay in your Schwab account but the mirror stops managing them (sell them yourself if you want out).`)) {
        r = await act({ action: "direction", direction, resetLegs: true });
      } else r = { ok: false, error: "Not switched" };
    }
    setMsg(r.ok ? (direction === "paused" ? "Paused: nothing is watched or placed" : `Now: ${direction} A-book trades`) : (r.error ?? "Failed"));
    setBusy(false);
    void load();
  };
  const saveSizing = () => {
    if (!sizeDraft) return;
    const sizing =
      sizeDraft.mode === "env"
        ? null
        : sizeDraft.mode === "one"
          ? { mode: "shares", shares: 1 }
          : sizeDraft.mode === "shares"
            ? { mode: "shares", shares: Number(sizeDraft.shares) }
            : { mode: "multiplier", multiplier: Number(sizeDraft.multiplier) };
    void run({ action: "sizing", sizing }, "Size saved").then(() => setSizeDraft(null));
  };
  const flatten = () => {
    if (!v) return;
    const what = flattenEverything ? `EVERY position you hold in ${v.symbols.join(", ")} (longs sold, shorts covered)` : `the mirror's positions in ${v.symbols.join(", ")} (longs sold, shorts covered)`;
    const real = v.mode !== "dry_run";
    if (!confirm(`FLATTEN${real ? "" : " (dry run: simulated)"}\n\n1. Pause the mirror (nothing new is watched or placed)\n2. Cancel the mirror's open orders\n3. Close ${what}${real ? " in your Schwab account now" : ""}\n\nOnly authorized tickers are touched. Continue?`)) return;
    void run({ action: "flatten", all: flattenEverything }, "Flattened and paused (see the log)");
  };
  const saveTickers = (list: string[], done: string) => void run({ action: "tickers", tickers: list }, done);
  const setMode = (mode: string) => {
    if (mode === "auto" && !confirm("Auto places REAL orders in your Schwab account as soon as the A-book trades. Switch to Auto?")) return;
    if (mode === "approve" && !confirm("Approve mode queues REAL orders for you to approve. Switch to Approve?")) return;
    void run({ action: "mode", mode }, `Mode: ${MODE_LABEL[mode]}`);
  };
  return (
    <section className="card space-y-3 p-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="font-bold text-accent">
          Mirror A-book trades{v ? ` (${v.tickers.join(", ")})` : ""}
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
              <StatusLights v={v} />
              {(() => {
                // Problems spelled out: red health lines, and the live switch when real orders would be blocked.
                const red = [v.health.listener, v.health.cron, v.health.alpaca, v.health.schwab, v.health.firewall].filter((h) => h.level === "down").map((h) => h.text);
                if (!v.liveSwitch && v.mode !== "dry_run") red.push(`Server live switch (STOCK_LIVE_TRADING) is off: ${MODE_LABEL[v.mode]} orders will be blocked`);
                if (!red.length) return null;
                return (
                  <div className="space-y-0.5 rounded-lg border border-loss/60 bg-loss/10 p-2 text-sm text-loss">
                    {red.map((t) => (
                      <div key={t}>🔴 {t}</div>
                    ))}
                  </div>
                );
              })()}

              <div className="flex flex-wrap items-center gap-1.5 text-sm">
                <span className="text-xs text-ink-2">Copying:</span>
                <b className={v.herAlpaca?.live ? "text-loss" : ""}>
                  A-book {v.herAlpaca?.source === "none" || !v.herAlpaca ? "(no keys)" : `${v.herAlpaca.live ? "LIVE" : "Paper"}${v.herAlpaca.account ? ` …${v.herAlpaca.account}` : ""}`}
                </b>
                <span className="text-muted">→</span>
                <b>
                  my Schwab {v.schwabAccount ? `••${v.schwabAccount.last4}` : "(not found)"}
                </b>
                {v.schwabAccount && (v.schwabAccount.nickname || v.schwabAccount.type) && (
                  <span className="text-xs text-muted">{[v.schwabAccount.nickname, v.schwabAccount.type?.toLowerCase()].filter(Boolean).join(" · ")}</span>
                )}
              </div>
              {v.paused && <div className="rounded-lg border border-warn/60 bg-warn/10 p-2 text-sm text-warn">Paused: not watching the A-book account and not placing orders. The Railway listener disconnects within a minute.</div>}
              <div className="flex flex-wrap items-center gap-2">
                <span className="text-xs text-ink-2">A-book trades:</span>
                {(
                  [
                    ["invert", "Invert"],
                    ["copy", "Copy"],
                    ["paused", "⏸ Pause all"],
                  ] as const
                ).map(([k, label]) => {
                  const on = k === "paused" ? v.paused : !v.paused && v.direction === k;
                  return (
                    <button
                      key={k}
                      disabled={busy}
                      onClick={() => !on && void setDirection(k)}
                      className={`rounded-lg px-3 py-1.5 text-sm font-semibold ${on ? (k === "paused" ? "bg-warn text-page" : "bg-accent text-page") : "border border-border text-ink-2"}`}
                    >
                      {v.paused && k !== "paused" && v.direction === k ? `▶ Resume ${label.toLowerCase()}` : label}
                    </button>
                  );
                })}
              </div>
              <div className="flex flex-wrap items-center gap-2 rounded-lg border border-loss/50 p-2">
                <button disabled={busy} onClick={flatten} className="rounded-lg bg-loss px-3 py-1.5 text-sm font-bold text-page">
                  ⛔ Flatten &amp; pause
                </button>
                <label className="flex items-center gap-1 text-xs text-ink-2">
                  <input type="checkbox" checked={flattenEverything} onChange={(e) => setFlattenEverything(e.target.checked)} />
                  also close positions I opened myself in these tickers
                </label>
                <span className="text-xs text-muted">Kill switch: pauses the mirror, cancels its open orders, and closes its positions (sells longs, covers shorts). Only these tickers are touched.</span>
              </div>

              <div className="rounded-lg border border-border/60 p-2">
                <button type="button" onClick={() => setShowSettings(!showSettings)} className="flex w-full flex-wrap items-center gap-2 text-left text-sm">
                  <span className="font-semibold text-ink-2">{showSettings ? "▾" : "▸"} ⚙ Settings</span>
                  {!showSettings && (
                    <span className="text-xs text-muted">
                      {v.tickers.join(", ")} · {v.sizing} · {v.caps} · entries {v.entryWindow ? `${v.entryWindow.from}–${v.entryWindow.to}` : "any time"} · close positions {v.cutoff ?? "off"} · cancel orders {v.ordersCutoff ?? "off"} · extended hours ±{v.extLimitPct}%
                    </span>
                  )}
                </button>
                {showSettings && (
                  <div className="mt-2 space-y-3">
              <HerAlpacaKeys v={v} busy={busy} run={run} />
              <StopTakeProfit v={v} busy={busy} run={run} />
              <div className="flex flex-wrap items-center gap-2">
                <span className="text-xs text-ink-2">Tickers:</span>
                {v.tickers.map((t) => (
                  <span key={t} className="flex items-center gap-1 rounded-lg border border-border px-2 py-1 text-sm">
                    {t}
                    <button
                      disabled={busy || v.tickers.length < 2}
                      title={v.tickers.length < 2 ? "Keep at least one (use Pause to stop)" : `Remove ${t}`}
                      className="text-muted hover:text-loss"
                      onClick={() => confirm(`Stop watching ${t}?`) && saveTickers(v.tickers.filter((x) => x !== t), `Removed ${t}`)}
                    >
                      ×
                    </button>
                  </span>
                ))}
                <input
                  className={`${inputCls} w-36`}
                  placeholder="e.g. AAPL"
                  value={newTicker}
                  onChange={(e) => setNewTicker(e.target.value.toUpperCase())}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" && newTicker.trim()) {
                      saveTickers([...v.tickers, newTicker.trim()], `Added ${newTicker.trim()}`);
                      setNewTicker("");
                    }
                  }}
                />
                <button
                  disabled={busy || !newTicker.trim()}
                  className="rounded-lg border border-border px-2 py-1 text-xs"
                  onClick={() => {
                    saveTickers([...v.tickers, newTicker.trim()], `Added ${newTicker.trim()}`);
                    setNewTicker("");
                  }}
                >
                  Add
                </button>
                <span className="text-xs text-muted">the mirror always trades the A-book&apos;s exact ticker</span>
              </div>

              <div className="flex flex-wrap items-center gap-2">
                <span className="text-xs text-ink-2">Entry window (ET):</span>
                {windowDraft !== null ? (
                  <>
                    <input type="time" className={`${inputCls} w-32`} value={windowDraft.from} onChange={(e) => setWindowDraft({ ...windowDraft, from: e.target.value })} />
                    <span className="text-xs text-muted">to</span>
                    <input type="time" className={`${inputCls} w-32`} value={windowDraft.to} onChange={(e) => setWindowDraft({ ...windowDraft, to: e.target.value })} />
                    <button disabled={busy || !windowDraft.from || !windowDraft.to} className="rounded-lg bg-accent px-2 py-1 text-xs font-semibold text-page" onClick={() => void run({ action: "entryWindow", window: windowDraft }, "Entry window saved").then(() => setWindowDraft(null))}>
                      Save
                    </button>
                    <button className="rounded-lg border border-border px-2 py-1 text-xs" onClick={() => setWindowDraft(null)}>
                      Cancel
                    </button>
                  </>
                ) : (
                  <>
                    <b className="text-sm">{v.entryWindow ? `${hm12(v.entryWindow.from)} – ${hm12(v.entryWindow.to)}` : "any time"}</b>
                    {v.entryWindow && v.entryClosed && <span className="text-xs text-warn">outside now: not opening</span>}
                    <button className="text-xs text-accent underline" onClick={() => setWindowDraft(v.entryWindow ?? { from: "09:30", to: "11:00" })}>
                      {v.entryWindow ? "Change" : "Set"}
                    </button>
                    {v.entryWindow && (
                      <button disabled={busy} className="text-xs text-muted underline" onClick={() => void run({ action: "entryWindow", window: null }, "Entry window removed")}>
                        Remove
                      </button>
                    )}
                    <span className="text-xs text-muted">open and add only in this window; outside it exits still follow the A-book</span>
                  </>
                )}
              </div>

              <TimedSwitch
                label="Close open positions at (ET):"
                time={v.cutoff}
                last={v.cutoffLast}
                busy={busy}
                passed={v.cutoffActive ? "passed today: positions closed, nothing new until tomorrow" : null}
                help="each day at this time, close whatever the mirror still holds at market and open nothing new until tomorrow; a position closed this way is not re-entered until the A-book has closed it"
                save={(t) => run({ action: "cutoff", cutoff: t }, t ? `Positions close at ${hm12(t)} ET` : "Auto-close of positions off")}
              />
              <TimedSwitch
                label="Cancel pending orders at (ET):"
                time={v.ordersCutoff}
                last={v.ordersCutoffLast}
                busy={busy}
                passed={v.ordersCutoffActive ? "passed today: resting orders cancelled, none until tomorrow" : null}
                help="each day at this time, cancel the mirror's resting exit orders (limits, stops, OCO) and place none until tomorrow"
                save={(t) => run({ action: "ordersCutoff", ordersCutoff: t }, t ? `Pending orders cancel at ${hm12(t)} ET` : "Auto-cancel of pending orders off")}
              />

              <div className="flex flex-wrap items-center gap-2">
                <span className="text-xs text-ink-2">My size:</span>
                {sizeDraft ? (
                  <>
                    {(
                      [
                        ["one", "1 share"],
                        ["shares", "shares"],
                        ["multiplier", "× A-book shares"],
                        ["env", "env default"],
                      ] as const
                    ).map(([k, label]) => (
                      <label key={k} className="flex items-center gap-1 text-sm">
                        <input type="radio" checked={sizeDraft.mode === k} onChange={() => setSizeDraft({ ...sizeDraft, mode: k })} />
                        {k === "shares" ? (
                          <input className={`${inputCls} w-20`} inputMode="numeric" value={sizeDraft.shares} onFocus={() => setSizeDraft({ ...sizeDraft, mode: "shares" })} onChange={(e) => setSizeDraft({ ...sizeDraft, mode: "shares", shares: e.target.value })} />
                        ) : k === "multiplier" ? (
                          <input className={`${inputCls} w-20`} inputMode="decimal" value={sizeDraft.multiplier} onFocus={() => setSizeDraft({ ...sizeDraft, mode: "multiplier" })} onChange={(e) => setSizeDraft({ ...sizeDraft, mode: "multiplier", multiplier: e.target.value })} />
                        ) : null}
                        {label}
                      </label>
                    ))}
                    <button disabled={busy} className="rounded-lg bg-accent px-2 py-1 text-xs font-semibold text-page" onClick={saveSizing}>
                      Save
                    </button>
                    <button className="rounded-lg border border-border px-2 py-1 text-xs" onClick={() => setSizeDraft(null)}>
                      Cancel
                    </button>
                  </>
                ) : (
                  <>
                    <b className="text-sm">{v.sizing}</b>
                    {!v.sizingChoice && <span className="text-xs text-muted">(from MIRROR_SIZING)</span>}
                    <button
                      className="text-xs text-accent underline"
                      onClick={() => {
                        const c = v.sizingChoice;
                        setSizeDraft({
                          mode: !c ? "env" : c.mode === "multiplier" ? "multiplier" : c.shares === 1 ? "one" : "shares",
                          shares: c?.mode === "shares" ? String(c.shares) : "5",
                          multiplier: c?.mode === "multiplier" ? String(c.multiplier) : "1",
                        });
                      }}
                    >
                      Change
                    </button>
                    <span className="text-xs text-muted">example at 1 share: the A-book opens 1,040 → you 1. The A-book adds 1,040 → you add 1. The A-book closes half → you close half (rounded). The A-book closes all → you close all.</span>
                  </>
                )}
              </div>

              <div className="flex flex-wrap items-center gap-2">
                <span className="text-xs text-ink-2">Limits:</span>
                {capDraft ? (
                  <>
                    <label className="flex items-center gap-1 text-xs text-ink-2">
                      max order $
                      <input className={`${inputCls} w-24`} inputMode="numeric" value={capDraft.order} onChange={(e) => setCapDraft({ ...capDraft, order: e.target.value })} placeholder="no limit" />
                    </label>
                    <label className="flex items-center gap-1 text-xs text-ink-2">
                      max position per ticker $
                      <input className={`${inputCls} w-24`} inputMode="numeric" value={capDraft.position} onChange={(e) => setCapDraft({ ...capDraft, position: e.target.value })} placeholder="no limit" />
                    </label>
                    <button
                      disabled={busy}
                      className="rounded-lg bg-accent px-2 py-1 text-xs font-semibold text-page"
                      onClick={() => void run({ action: "caps", order: capDraft.order, position: capDraft.position }, "Limits saved").then(() => setCapDraft(null))}
                    >
                      Save
                    </button>
                    <button className="rounded-lg border border-border px-2 py-1 text-xs" onClick={() => setCapDraft(null)}>
                      Cancel
                    </button>
                    <span className="text-xs text-muted">leave blank for no limit</span>
                  </>
                ) : (
                  <>
                    <b className="text-sm">{v.caps}</b>
                    <button
                      className="text-xs text-accent underline"
                      onClick={() => setCapDraft({ order: v.capValues?.order ? String(v.capValues.order) : "", position: v.capValues?.position ? String(v.capValues.position) : "" })}
                    >
                      Change
                    </button>
                    <span className="text-xs text-muted">the largest single order, and the most the mirror will hold in one ticker (long or short)</span>
                  </>
                )}
              </div>

              <div className="flex flex-wrap items-center gap-2">
                <span className="text-xs text-ink-2">Extended-hours limit:</span>
                {[0.05, 0.1, 0.2, 0.3, 0.5].map((p) => (
                  <button
                    key={p}
                    disabled={busy}
                    onClick={() => v.extLimitPct !== p && void run({ action: "extlimit", pct: p }, `Limit buffer ${p}%`)}
                    className={`rounded-lg px-2 py-1 text-xs font-semibold ${v.extLimitPct === p ? "bg-accent text-page" : "border border-border text-ink-2"}`}
                  >
                    {p}%
                  </button>
                ))}
                <span className="text-xs text-muted">
                  pre- and after-market orders are limit orders: buy at most ask + {v.extLimitPct}%, sell at least bid − {v.extLimitPct}%. Tighter may not fill in a fast move. Regular hours use market orders.
                </span>
              </div>

                  </div>
                )}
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
                  {v.ordersToday} orders today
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

              {(() => {
                const u: Universe = { entries: v.tickers, symbols: v.symbols, opposite: v.opposite };
                const her = v.herLive ?? v.her;
                const legCell = (k: string) => {
                  const t = legTarget(k, v.direction, u);
                  return (
                    <td className="py-1 pr-2 text-right">
                      {legDraft ? (
                        <input className={`${inputCls} ml-auto w-16`} inputMode="numeric" value={legDraft[k] ?? ""} onChange={(e) => setLegDraft({ ...legDraft, [k]: e.target.value })} />
                      ) : (
                        <b>{v.legs[k] ?? 0}</b>
                      )}{" "}
                      <span className={`text-xs ${t.short ? "text-warn" : "text-muted"}`}>{t.short ? `${t.symbol} short` : t.symbol}</span>
                    </td>
                  );
                };
                return (
                  <div className="overflow-x-auto rounded-lg bg-surface-2 p-2">
                    {v.herError && <div className="text-xs text-loss">A-book account: {v.herError}</div>}
                    {v.mineError && <div className="text-xs text-loss">My Schwab: {v.mineError}</div>}
                    <table className="w-full text-sm">
                      <thead className="text-left text-xs text-muted">
                        <tr>
                          <th className="py-1 pr-2 font-normal">Ticker</th>
                          <th className="py-1 pr-2 font-normal">A-book account</th>
                          <th className="py-1 pr-2 font-normal">My Schwab</th>
                          {legDraft ? (
                            <>
                              <th className="py-1 pr-2 text-right font-normal" title="what the mirror holds against A-book long position">Mirror vs A-book long</th>
                              <th className="py-1 pr-2 text-right font-normal" title="what the mirror holds against A-book short position">Mirror vs A-book short</th>
                            </>
                          ) : (
                            <>
                              <th className="py-1 pr-2 text-right font-normal" title="A-book round trips today: flat → position → flat (a flip counts as one closing and one opening)">A-book trades today</th>
                              <th className="py-1 pr-2 text-right font-normal" title="share of A-book round trips today that made money">A-book accuracy</th>
                              <th className="py-1 pr-2 text-right font-normal" title="B-book (my Schwab) round trips today from the mirror's fills: flat → position → flat">B-book trades today</th>
                              <th className="py-1 pr-2 text-right font-normal" title="share of B-book round trips today that made money">B-book accuracy</th>
                            </>
                          )}
                        </tr>
                      </thead>
                      <tbody>
                        {v.symbols.map((sym) => {
                          const h = v.mine?.find((m) => m.symbol === sym);
                          const d = v.herDetail?.[sym];
                          return (
                            <tr key={sym} className="border-t border-border/50">
                              <td className="py-1 pr-2 font-semibold">{sym}</td>
                              <td className="py-1 pr-2">
                                {d ? `${qty(d.qty)} @ ${d.avg.toFixed(2)}` : qty(her?.[sym])}
                                {d && <OpenPl pl={d.pl} shares={d.qty} />}
                              </td>
                              <td className="py-1 pr-2">
                                {v.mine ? (h ? `${qty(h.qty)} @ ${h.avgPrice.toFixed(2)}` : "0") : "—"}
                                {h && h.pl !== null && <OpenPl pl={h.pl} shares={h.qty} />}
                              </td>
                              {legDraft ? (
                                <>
                                  {legCell(`${sym}+`)}
                                  {legCell(`${sym}-`)}
                                </>
                              ) : (
                                (() => {
                                  const cells = (t: DayTrades | undefined) => (
                                    <>
                                      <td className="py-1 pr-2 text-right">
                                        {t ? <b>{t.trades}</b> : "—"}
                                        {t?.open && <div className="text-xs text-muted">+1 open</div>}
                                      </td>
                                      <td className="py-1 pr-2 text-right">
                                        {t && t.trades > 0 ? (
                                          <>
                                            <b className={t.wins / t.trades >= 0.5 ? "text-gain" : "text-loss"}>{Math.round((t.wins / t.trades) * 100)}%</b>
                                            <div className="text-xs text-muted">
                                              {t.wins} of {t.trades} won
                                            </div>
                                          </>
                                        ) : (
                                          <span className="text-muted">—</span>
                                        )}
                                      </td>
                                    </>
                                  );
                                  return (
                                    <>
                                      {cells(v.herToday?.[sym])}
                                      {cells(v.myToday?.[sym])}
                                    </>
                                  );
                                })()
                              )}
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                    <div className="mt-1 flex gap-2">
                      {legDraft ? (
                        <>
                          <button
                            disabled={busy}
                            className="rounded-lg bg-accent px-2 py-1 text-xs font-semibold text-page"
                            onClick={() => {
                              const legs = Object.fromEntries(Object.keys(v.legs).map((k) => [k, Number(legDraft[k] ?? 0)]));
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
                        <button className="text-xs text-accent underline" onClick={() => setLegDraft(Object.fromEntries(Object.keys(v.legs).map((k) => [k, String(v.legs[k])])))}>
                          Edit the mirror&apos;s share counts
                        </button>
                      )}
                      {(v.stayOut ?? []).length > 0 && (
                        <span className="text-xs text-warn">Staying out of {v.stayOut.join(", ")}: the cutoff closed it and the A-book still holds that position. Copying resumes with the A-book&apos;s next entry.</span>
                      )}
                    </div>
                  </div>
                );
              })()}

              <MirrorPnlCard />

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
                {v.direction === "invert" ? "Invert: when the A-book is long SQQQ, I'm short SQQQ; when the A-book is short TQQQ, I'm long TQQQ." : "Copy: I hold the same side the A-book does, in the same ticker."} When the A-book reduces, the mirror
                closes the same fraction: never more than Schwab shows, and never shares I opened myself. Orders go out within seconds of an A-book fill through the Railway listener; a check every minute is the
                backup.
              </p>
            </>
          )}
        </>
      )}
    </section>
  );
}

/** Open P/L per share (so her 1,000 shares and my 4 compare directly) and in total. */
function OpenPl({ pl, shares }: { pl: number; shares: number }) {
  const per = shares ? pl / Math.abs(shares) : 0;
  return (
    <div className={`text-xs ${plClass(per)}`}>
      {Math.abs(per) < 1 ? `${per > 0 ? "+" : per < 0 ? "−" : ""}${Math.abs(per * 100).toFixed(1)}¢` : money(per, { sign: true, cents: true })}/sh{" "}
      <span className="text-muted">({money(pl, { sign: true, cents: true })})</span>
    </div>
  );
}

/**
 * Her Alpaca accounts: paper and live keys entered here (stored encrypted; the secret never comes back to the
 * browser), and a switch for which one the mirror copies.
 */
function HerAlpacaKeys({ v, busy, run }: { v: MirrorView; busy: boolean; run: (body: Record<string, unknown>, done: string) => Promise<void> }) {
  const [draft, setDraft] = useState<{ keyId: string; secret: string; live: boolean } | null>(null);
  const k = v.herAlpaca;
  const held = Object.entries(v.legs ?? {}).filter(([, n]) => Number(n) !== 0);
  const heldNote = held.length ? `The mirror still manages ${held.map(([t, n]) => `${n} ${t}`).join(", ")}; flatten first if those came from the other account. ` : "";
  const name = (live: boolean) => (live ? "LIVE" : "Paper");
  const slots: { slot: "paper" | "live"; live: boolean }[] = [
    { slot: "live", live: true },
    { slot: "paper", live: false },
  ];
  return (
    <div className="space-y-1.5">
      <div className="flex flex-wrap items-center gap-2">
        <span className="text-xs text-ink-2">A-book Alpaca accounts:</span>
        <span className="text-xs text-muted">
          copying{" "}
          <b className={k.live ? "text-loss" : "text-ink"}>
            {k.source === "none" ? "nothing (no keys yet)" : `${name(k.live)}${k.account ? ` …${k.account}` : ""}`}
          </b>
          {k.source === "env" ? " (from env vars)" : ""}
        </span>
      </div>
      {slots.map(({ slot, live }) => {
        const sv = k.slots[slot];
        const copying = k.active === slot;
        if (draft?.live === live)
          return (
            <form
              key={slot}
              className="flex flex-wrap items-center gap-2 pl-3"
              autoComplete="off"
              onSubmit={(e) => {
                e.preventDefault();
                const switches = copying || !k.active;
                if (switches && !confirm(`${heldNote}Saving these keys changes the account copied: the mirror pauses, and A-book ${name(live)} positions when you resume are the baseline. Save?`)) return;
                void run({ action: "alpacaKeys", keyId: draft.keyId, secret: draft.secret, live }, `Saved: A-book ${name(live)} keys work${switches ? ". Mirror paused, resume when ready" : ""}`).then(() => setDraft(null));
              }}
            >
              <span className={`w-12 text-xs font-semibold ${live ? "text-loss" : ""}`}>{name(live)}</span>
              <input className={`${inputCls} w-44`} placeholder="API key ID" value={draft.keyId} onChange={(e) => setDraft({ ...draft, keyId: e.target.value.trim() })} autoComplete="off" spellCheck={false} />
              <input className={`${inputCls} w-56`} type="password" placeholder="Secret key" value={draft.secret} onChange={(e) => setDraft({ ...draft, secret: e.target.value.trim() })} autoComplete="new-password" />
              <button type="submit" disabled={busy || !draft.keyId || !draft.secret} className="rounded-lg bg-accent px-2 py-1 text-xs font-semibold text-page disabled:opacity-50">
                Test &amp; save
              </button>
              <button type="button" className="rounded-lg border border-border px-2 py-1 text-xs" onClick={() => setDraft(null)}>
                Cancel
              </button>
              <span className="w-full text-xs text-muted">Checked with Alpaca before saving ({live ? "live" : "paper"} keys only), then stored encrypted. The secret is never shown again.</span>
            </form>
          );
        return (
          <div key={slot} className={`flex flex-wrap items-center gap-2 border-l-2 pl-3 ${copying ? "border-accent" : "border-transparent"}`}>
            <span className={`w-12 text-xs font-semibold ${live ? "text-loss" : ""}`}>{name(live)}</span>
            {sv ? (
              <>
                <span className="text-sm">
                  {sv.account ? `account …${sv.account} · ` : ""}key …{sv.keyIdEnd}
                </span>
                <span className="text-xs text-muted">saved {formatDateTimeET(sv.savedAt)}</span>
                {copying ? (
                  <span className="rounded bg-accent px-1.5 py-0.5 text-xs font-semibold text-page">copying</span>
                ) : (
                  <button
                    disabled={busy}
                    className="rounded-lg border border-accent px-2 py-0.5 text-xs font-semibold text-accent"
                    onClick={() =>
                      confirm(`${heldNote}Copy A-book ${name(live)} account instead? The mirror pauses; when you resume, A-book ${name(live)} positions at that moment are the baseline.`) &&
                      void run({ action: "alpacaUse", slot }, `Now copying A-book ${name(live)} account. Mirror paused, resume when ready`)
                    }
                  >
                    Copy this one
                  </button>
                )}
                <button className="text-xs text-accent underline" onClick={() => setDraft({ keyId: "", secret: "", live })}>
                  Replace
                </button>
                <button
                  disabled={busy}
                  className="text-xs text-loss underline"
                  onClick={() =>
                    confirm(`Remove A-book ${name(live)} keys?${copying ? " It's the account being copied: the mirror pauses and switches to the other one (or the env vars)." : ""}`) &&
                    void run({ action: "alpacaKeysClear", slot }, `A-book ${name(live)} keys removed${copying ? "; mirror paused" : ""}`)
                  }
                >
                  Remove
                </button>
              </>
            ) : (
              <>
                <span className="text-xs text-muted">no keys</span>
                <button className="text-xs text-accent underline" onClick={() => setDraft({ keyId: "", secret: "", live })}>
                  Enter keys
                </button>
              </>
            )}
          </div>
        );
      })}
      <div className="text-xs text-muted">Switching the account copied pauses the mirror; when you resume, A-book positions at that moment are the baseline (nothing from before is copied).</div>
    </div>
  );
}

/** One light per part of the chain: green = working, yellow = running but needs a look, red = down. Details on hover / tap. */
function StatusLights({ v }: { v: MirrorView }) {
  const [open, setOpen] = useState<string | null>(null);
  const items: [string, MirrorView["health"]["copier"]][] = [
    ["Copier", v.health.copier],
    ["Railway listener", v.health.listener],
    ["Vercel check", v.health.cron],
    ["A-book (Alpaca)", v.health.alpaca],
    ["B-book (Schwab)", v.health.schwab],
    ["Schwab firewall", v.health.firewall],
    ["Backup route", v.health.relay],
    ["Phone alerts", v.health.alerts],
  ];
  const dot = { ok: "bg-gain", warn: "bg-warn", down: "bg-loss" } as const;
  const shown = items.find(([k]) => k === open);
  return (
    <div className="space-y-1">
      <div className="flex flex-wrap gap-1.5">
        {items.map(([name, h]) => (
          <button
            key={name}
            title={h.text}
            onClick={() => setOpen(open === name ? null : name)}
            className={`flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-xs ${h.level === "down" ? "border-loss/60 text-loss" : h.level === "warn" ? "border-warn/60 text-warn" : "border-border text-ink-2"} ${open === name ? "bg-border/40" : ""}`}
          >
            <span className={`h-2.5 w-2.5 rounded-full ${dot[h.level]}`} aria-hidden />
            {name}
            <span className="sr-only">: {h.level === "ok" ? "working" : h.level === "warn" ? "needs a look" : "down"}</span>
          </button>
        ))}
      </div>
      {shown && <div className="text-xs text-muted">{shown[1].text}</div>}
    </div>
  );
}

/** "Take-profit at her stop": switch, and the limit orders of mine now waiting at Schwab. */
function StopTakeProfit({ v, busy, run }: { v: MirrorView; busy: boolean; run: (body: Record<string, unknown>, done: string) => Promise<void> }) {
  return (
    <div className="space-y-1">
      <div className="flex flex-wrap items-center gap-2">
        <span className="text-xs text-ink-2">Take-profit at A-book stop:</span>
        <div className="flex overflow-hidden rounded-lg border border-border text-xs">
          {[false, true].map((on) => (
            <button
              key={String(on)}
              disabled={busy || v.stopTp === on}
              onClick={() =>
                (!on || confirm("Turn on take-profit at A-book stop? When the A-book has a stop order (e.g. A-book OCO's stop), a limit order of yours waits at Schwab at the same price and follows it when the A-book moves it. If the A-book exits and yours hasn't filled within 1 second, it is cancelled and you exit at market.")) &&
                void run({ action: "stopTp", on }, on ? "Take-profit at A-book stop is on" : "Take-profit at A-book stop is off (any waiting orders cancelled)")
              }
              className={`px-2.5 py-1 ${v.stopTp === on ? "bg-accent text-page" : "text-ink-2"}`}
            >
              {on ? "On" : "Off"}
            </button>
          ))}
        </div>
        <span className="text-xs text-muted">
          a limit order of yours waits at Schwab at A-book stop price (A-book stop is your take-profit), moves when the A-book moves it, and goes to market if the A-book&apos;s stop fills and yours doesn&apos;t within 1 s. Invert, regular hours only.
        </span>
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <span className="text-xs text-ink-2">Stop at A-book profit target:</span>
        <div className="flex overflow-hidden rounded-lg border border-border text-xs">
          {[false, true].map((on) => (
            <button
              key={String(on)}
              disabled={busy || v.targetStop === on}
              onClick={() =>
                (!on ||
                  confirm(
                    "Turn on stop at A-book profit target? When the A-book has a profit-target limit (e.g. the take-profit half of its bracket), a stop order of yours waits at Schwab at the same price and follows it when the A-book moves it. A stop triggers when the price touches it, even if the A-book's limit doesn't fill: then you're out and stay out until the A-book's position changes. With take-profit at A-book stop on too, both go to Schwab as one OCO order (one fills, the other is cancelled).",
                  )) &&
                void run({ action: "targetStop", on }, on ? "Stop at A-book profit target is on" : "Stop at A-book profit target is off (any waiting orders cancelled)")
              }
              className={`px-2.5 py-1 ${v.targetStop === on ? "bg-accent text-page" : "text-ink-2"}`}
            >
              {on ? "On" : "Off"}
            </button>
          ))}
        </div>
        <span className="text-xs text-muted">
          a stop order of yours waits at Schwab at the A-book&apos;s profit-target price (A-book profit target is your stop) and moves when the A-book moves it. Off: you exit at market after the A-book&apos;s target fills. Invert, regular hours only.
        </span>
      </div>
      {v.takeProfits.length > 0 && (
        <ul className="pl-3 text-xs">
          {v.takeProfits.map((t) => (
            <li key={t.symbol}>
              <span className="font-semibold">{t.dry ? "Dry run: " : "Waiting at Schwab: "}</span>
              {t.side.replace(/_/g, " ")} {t.shares - t.filled} {t.symbol} {[t.price != null ? `limit ${t.price.toFixed(2)}` : "", t.stopPx != null ? `stop ${t.stopPx.toFixed(2)}` : ""].filter(Boolean).join(" / ")}
              {t.price != null && t.stopPx != null ? " (OCO)" : ""}
              {t.filled ? ` (${t.filled} filled)` : ""}
              <span className="text-muted">
                {" "}
                · since {formatDateTimeET(t.at)}
                {t.orderId ? ` · order ${t.orderId}` : ""}
              </span>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

/** An On/Off switch with a daily time (ET). Off keeps the time, so On brings it back. */
function TimedSwitch({ label, time, last, busy, passed, help, save }: { label: string; time: string | null; last: string | null; busy: boolean; passed: string | null; help: string; save: (t: string | null) => Promise<unknown> }) {
  const [draft, setDraft] = useState<string | null>(null);
  const shown = draft ?? time ?? last ?? "15:59";
  const chip = (on: boolean) => `px-2.5 py-1 text-xs font-semibold ${on ? "bg-accent text-page" : "text-ink-2"}`;
  return (
    <div className="flex flex-wrap items-center gap-2">
      <span className="text-xs text-ink-2">{label}</span>
      <div className="flex overflow-hidden rounded-lg border border-border" role="group" aria-label={label}>
        <button disabled={busy} aria-pressed={!!time} className={chip(!!time)} onClick={() => !time && void save(shown).then(() => setDraft(null))}>
          On
        </button>
        <button disabled={busy} aria-pressed={!time} className={chip(!time)} onClick={() => time && void save(null)}>
          Off
        </button>
      </div>
      <input type="time" aria-label={`${label} time`} className={`${inputCls} w-32`} value={shown} onChange={(e) => setDraft(e.target.value)} />
      {draft !== null && draft !== time && !!time && (
        <button disabled={busy || !draft} className="rounded-lg bg-accent px-2 py-1 text-xs font-semibold text-page" onClick={() => void save(draft).then(() => setDraft(null))}>
          Save time
        </button>
      )}
      {passed && <span className="text-xs text-warn">{passed}</span>}
      <span className="text-xs text-muted">{help}</span>
    </div>
  );
}
