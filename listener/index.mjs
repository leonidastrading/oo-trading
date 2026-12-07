// Inverse mirror listener (runs on Railway, always on). It holds Alpaca's trade_updates stream open for her
// paper account and, the moment a TQQQ or SQQQ fill arrives, calls the dashboard's mirror poll, which reads
// her positions, diffs them and sends my Schwab order. The once-a-minute Vercel cron stays as a backup.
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
const SYMBOLS = new Set(["TQQQ", "SQQQ"]);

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
    for (let attempt = 0; attempt < 4; attempt++) {
      const t0 = Date.now();
      const res = await fetch(`${POLL}?source=stream`, { method: "POST", headers: { Authorization: `Bearer ${CRON}` }, signal: AbortSignal.timeout(40_000) }).catch((e) => ({ ok: false, status: 0, json: async () => ({ error: e.message }) }));
      const body = await res.json().catch(() => ({}));
      log(`poll (${why}) → ${res.status} in ${Date.now() - t0} ms`, JSON.stringify(body));
      // Busy = the cron is mid-run; no change seen = her position may lag the fill by a moment. Try again soon.
      if (body.busy || (res.ok && body.intents === 0 && attempt === 0)) {
        await new Promise((r) => setTimeout(r, body.busy ? 1500 : 800));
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
function connect() {
  const ws = new WebSocket(STREAM);
  let alive = true;
  const ping = setInterval(() => {
    if (!alive) return ws.terminate();
    alive = false;
    ws.ping();
  }, 30_000);
  ws.on("pong", () => (alive = true));
  ws.on("open", () => {
    log(`connected to ${STREAM}`);
    ws.send(JSON.stringify({ action: "auth", key: KEY, secret: SECRET }));
  });
  ws.on("message", (raw) => {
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
        ws.send(JSON.stringify({ action: "listen", data: { streams: ["trade_updates"] } }));
      } else {
        log("NOT authorized: check ALPACA_KEY_ID / ALPACA_SECRET_KEY");
      }
      return;
    }
    if (msg.stream !== "trade_updates") return;
    const ev = msg.data?.event;
    const o = msg.data?.order ?? {};
    if ((ev === "fill" || ev === "partial_fill") && SYMBOLS.has(o.symbol)) {
      log(`her ${ev}: ${o.side} ${msg.data?.qty ?? o.filled_qty} ${o.symbol} @ ${msg.data?.price ?? o.filled_avg_price}`);
      void trigger(`${o.symbol} ${ev}`);
    }
  });
  ws.on("close", (code) => {
    clearInterval(ping);
    log(`stream closed (${code}); reconnecting in ${backoff / 1000}s`);
    setTimeout(connect, backoff);
    backoff = Math.min(backoff * 2, 60_000);
  });
  ws.on("error", (e) => log(`stream error: ${e.message}`));
}

log("mirror listener starting");
connect();
