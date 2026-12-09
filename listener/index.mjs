// Mirror listener (runs on Railway, always on). It holds Alpaca's trade_updates stream open for her
// paper account and, the moment a fill in an authorized ticker arrives, calls the dashboard's mirror poll, which reads
// her positions, diffs them and sends my Schwab order. Every 5 s it also asks for a position check. The
// once-a-minute Vercel cron stays as a backup.
//
// Env: ALPACA_KEY_ID, ALPACA_SECRET_KEY, CRON_SECRET (required);
//      ALPACA_STREAM_URL (default wss://paper-api.alpaca.markets/stream),
//      MIRROR_POLL_URL (default https://oo-trading.vercel.app/api/mirror/poll).
// It never logs a key or secret, and it never trades itself: all rules and orders stay on the server.
import WebSocket from "ws";

const env = (k, d) => process.env[k] || d;
const KEY = env("ALPACA_KEY_ID");
const SECRET = env("ALPACA_SECRET_KEY");
const CRON = env("CRON_SECRET");
const STREAM = env("ALPACA_STREAM_URL", "wss://paper-api.alpaca.markets/stream");
const POLL = env("MIRROR_POLL_URL", "https://oo-trading.vercel.app/api/mirror/poll");
const missing = [["ALPACA_KEY_ID", KEY], ["ALPACA_SECRET_KEY", SECRET], ["CRON_SECRET", CRON]].filter(([, v]) => !v).map(([k]) => k);
if (missing.length) {
  console.error(`Missing env: ${missing.join(", ")}`);
  process.exit(1);
}

const ts = () => new Date().toISOString();
const log = (...a) => console.log(ts(), ...a);
// Authorized tickers: refreshed from the dashboard every minute (TQQQ/SQQQ until the first answer).
let SYMBOLS = new Set(["TQQQ", "SQQQ"]);

// ---- Trigger the mirror: one call at a time; a fill that lands mid-call queues exactly one more. ----
let inFlight = false;
let again = false;
async function trigger(why) {
  if (inFlight) {
    again = true;
    return;
  }
  inFlight = true;
  try {
    for (let attempt = 0; attempt < 8; attempt++) {
      const t0 = Date.now();
      const res = await fetch(`${POLL}?source=stream`, { method: "POST", headers: { Authorization: `Bearer ${CRON}` }, signal: AbortSignal.timeout(40_000) }).catch((e) => ({ ok: false, status: 0, json: async () => ({ error: e.message }) }));
      const body = await res.json().catch(() => ({}));
      log(`poll (${why}) → ${res.status} in ${Date.now() - t0} ms`, JSON.stringify(body));
      // Busy = another check is mid-run (it frees the lock within about a second); no change seen = her position
      // may lag the fill by a moment. Try again soon.
      if (body.busy || (res.ok && body.intents === 0 && attempt === 0)) {
        await new Promise((r) => setTimeout(r, body.busy ? 300 : 500));
        continue;
      }
      break;
    }
  } finally {
    inFlight = false;
    if (again) {
      again = false;
      void trigger("fill during the last call");
    }
  }
}

// ---- Alpaca trade_updates stream, with reconnects ----
let backoff = 1000;
let ws = null; // the open socket, if any
let paused = false;
// Reported to the dashboard so it can show whether instant trading is live.
let stream = "connecting"; // connecting | connected | disconnected | unauthorized | paused
let streamSince = Date.now();
const setStream = (s) => {
  if (s === stream) return;
  stream = s;
  streamSince = Date.now();
  void checkPaused(); // tell the dashboard now, not in up to a minute
};
function connect() {
  if (paused || ws) return;
  const sock = new WebSocket(STREAM);
  ws = sock;
  let alive = true;
  const ping = setInterval(() => {
    if (!alive) return sock.terminate();
    alive = false;
    sock.ping();
  }, 30_000);
  sock.on("pong", () => (alive = true));
  sock.on("open", () => {
    log(`connected to ${STREAM}`);
    sock.send(JSON.stringify({ action: "auth", key: KEY, secret: SECRET }));
  });
  sock.on("message", (raw) => {
    let msg;
    try {
      msg = JSON.parse(raw.toString());
    } catch {
      return;
    }
    if (msg.stream === "authorization") {
      if (msg.data?.status === "authorized") {
        backoff = 1000;
        log("authorized; listening for trade_updates");
        setStream("connected");
        sock.send(JSON.stringify({ action: "listen", data: { streams: ["trade_updates"] } }));
      } else {
        log("NOT authorized: check ALPACA_KEY_ID / ALPACA_SECRET_KEY");
        setStream("unauthorized");
      }
      return;
    }
    if (msg.stream !== "trade_updates" || paused) return;
    const ev = msg.data?.event;
    const o = msg.data?.order ?? {};
    if ((ev === "fill" || ev === "partial_fill") && SYMBOLS.has(o.symbol)) {
      log(`her ${ev}: ${o.side} ${msg.data?.qty ?? o.filled_qty} ${o.symbol} @ ${msg.data?.price ?? o.filled_avg_price}`);
      void trigger(`${o.symbol} ${ev}`);
    }
  });
  sock.on("close", (code) => {
    clearInterval(ping);
    if (ws === sock) ws = null;
    if (paused) {
      setStream("paused");
      return log("stream closed: mirror paused on the dashboard");
    }
    if (stream !== "unauthorized") setStream("disconnected");
    log(`stream closed (${code}); reconnecting in ${backoff / 1000}s`);
    setTimeout(connect, backoff);
    backoff = Math.min(backoff * 2, 60_000);
  });
  sock.on("error", (e) => log(`stream error: ${e.message}`));
}

// ---- Pause: every minute ask the dashboard; paused = close the stream, resumed = open it again. ----
async function checkPaused() {
  try {
    const q = new URLSearchParams({ status: "1", stream, since: String(streamSince) });
    const res = await fetch(`${POLL}?${q}`, { headers: { Authorization: `Bearer ${CRON}` }, signal: AbortSignal.timeout(15_000) });
    const body = await res.json();
    if (!res.ok || typeof body.paused !== "boolean") return; // unknown: keep things as they are
    if (Array.isArray(body.symbols) && body.symbols.length) {
      const next = new Set(body.symbols);
      if ([...next].join() !== [...SYMBOLS].join()) log(`tickers: ${[...next].join(", ")}`);
      SYMBOLS = next;
    }
    if (body.paused && !paused) {
      paused = true;
      log("mirror paused: disconnecting from Alpaca");
      ws?.close();
    } else if (!body.paused && paused) {
      paused = false;
      log("mirror resumed: reconnecting");
      connect();
    }
  } catch (e) {
    log(`status check failed: ${e.message}`);
  }
}

// ---- Position check: every few seconds the dashboard compares each mirror position with hers and fixes any
// difference (a skipped, failed or unfilled order). Skipped while paused or while a fill-triggered call runs.
const CHECK_MS = Math.max(Number(env("MIRROR_CHECK_SECONDS", "5")) * 1000, 2000);
let checking = false;
async function positionCheck() {
  if (paused || inFlight || checking) return;
  checking = true;
  try {
    const res = await fetch(`${POLL}?source=check`, { method: "POST", headers: { Authorization: `Bearer ${CRON}` }, signal: AbortSignal.timeout(40_000) });
    const body = await res.json().catch(() => ({}));
    if (!res.ok && !body.busy) log(`position check → ${res.status}`, JSON.stringify(body));
  } catch (e) {
    log(`position check failed: ${e.message}`);
  } finally {
    checking = false;
  }
}

log("mirror listener starting");
await checkPaused();
connect();
setInterval(checkPaused, 60_000);
setInterval(positionCheck, CHECK_MS);
