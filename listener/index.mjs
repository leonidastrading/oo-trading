// Mirror listener (runs on Railway, always on). It holds Alpaca's trade_updates stream open for her
// Alpaca account (paper or live) and, the moment a fill in an authorized ticker arrives, calls the dashboard's mirror poll, which reads
// her positions, diffs them and sends my Schwab order. Every 5 s it also asks for a position check. The
// once-a-minute Vercel cron stays as a backup.
//
// Her keys: the ones saved on the dashboard (Mirror → Her Alpaca account) are fetched from it and win; a change
// there makes it reconnect within a minute. ALPACA_KEY_ID / ALPACA_SECRET_KEY / ALPACA_STREAM_URL are the fallback.
// Env: CRON_SECRET (required); MIRROR_POLL_URL (default https://oo-trading.vercel.app/api/mirror/poll);
//      ALPACA_KEY_ID, ALPACA_SECRET_KEY, ALPACA_STREAM_URL (default wss://paper-api.alpaca.markets/stream): fallback only.
// It never logs a key or secret, and it never trades itself: all rules and orders stay on the server.
//
// Schwab relay (backup route): the dashboard can send its Schwab requests out from here instead of from Vercel
// (see src/lib/schwab/net.ts). It's an HTTPS tunnel (HTTP CONNECT) to api.schwabapi.com:443 only, signed with
// CRON_SECRET: it passes encrypted bytes both ways and can't read the requests, the Schwab login or the answers.
// Reached through a Railway TCP Proxy pointed at RELAY_PORT (default 8080).
import crypto from "node:crypto";
import http from "node:http";
import net from "node:net";
import WebSocket from "ws";

const env = (k, d) => process.env[k] || d;
const ENV_KEYS = { keyId: env("ALPACA_KEY_ID"), secret: env("ALPACA_SECRET_KEY"), stream: env("ALPACA_STREAM_URL", "wss://paper-api.alpaca.markets/stream") };
const CRON = env("CRON_SECRET");
const POLL = env("MIRROR_POLL_URL", "https://oo-trading.vercel.app/api/mirror/poll");
if (!CRON) {
  console.error("Missing env: CRON_SECRET");
  process.exit(1);
}
// The keys in use (never logged): from the dashboard when saved there, else the env vars; null = none anywhere yet.
let KEYS = null;
let keysVersion = null; // the dashboard's version of her keys, from the status check
async function loadKeys() {
  try {
    const res = await fetch(`${POLL}?creds=1`, { headers: { Authorization: `Bearer ${CRON}` }, signal: AbortSignal.timeout(15_000) });
    const body = await res.json();
    if (!res.ok || body.ok !== true) throw new Error(`dashboard answered ${res.status}`);
    const c = body.creds;
    KEYS = c?.keyId && c?.secret && c?.stream ? c : ENV_KEYS.keyId && ENV_KEYS.secret ? ENV_KEYS : null;
    log(`her keys: ${KEYS === c ? "from the dashboard" : KEYS ? "from env vars" : "none yet (enter them on the dashboard)"}${KEYS ? `, ${KEYS.stream}` : ""}`);
    return true;
  } catch (e) {
    log(`could not fetch her keys from the dashboard: ${e.message}`);
    if (!KEYS && ENV_KEYS.keyId && ENV_KEYS.secret) KEYS = ENV_KEYS;
    return false;
  }
}

const ts = () => new Date().toISOString();
const log = (...a) => console.log(ts(), ...a);
// Authorized tickers: refreshed from the dashboard every minute (TQQQ/SQQQ until the first answer).
let SYMBOLS = new Set(["TQQQ", "SQQQ"]);

// ---- Trigger the mirror: one call at a time; a fill that lands mid-call queues exactly one more. ----
let inFlight = false;
let again = false;
// When the listener heard the earliest message not yet handed to a call (sent along for the per-step timing).
let heardAt = null;
// Her fills heard on the stream and not yet handed to a call: sent along, so the dashboard doesn't have to wait
// for Alpaca's fill list to show them (it lags the stream by a second or two on exits).
let heardFills = [];
async function trigger(why, heard = Date.now(), fill = null) {
  heardAt = heardAt === null ? heard : Math.min(heardAt, heard);
  if (fill) heardFills.push(fill);
  if (inFlight) {
    again = true;
    return;
  }
  inFlight = true;
  const myHeard = heardAt;
  heardAt = null;
  const myFills = heardFills.slice(-20);
  heardFills = [];
  try {
    for (let attempt = 0; attempt < 8; attempt++) {
      const t0 = Date.now();
      const res = await fetch(`${POLL}?source=stream&heard=${myHeard}&sent=${t0}&try=${attempt}`, { method: "POST", headers: { Authorization: `Bearer ${CRON}`, "Content-Type": "application/json" }, body: JSON.stringify({ fills: myFills }), signal: AbortSignal.timeout(40_000) }).catch((e) => ({ ok: false, status: 0, json: async () => ({ error: e.message }) }));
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
      void trigger("fill during the last call", heardAt ?? Date.now());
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
  if (!KEYS) {
    setStream("unauthorized");
    return; // the status check retries once keys appear on the dashboard
  }
  const { keyId, secret, stream: url } = KEYS;
  const sock = new WebSocket(url);
  ws = sock;
  let alive = true;
  const ping = setInterval(() => {
    if (!alive) return sock.terminate();
    alive = false;
    sock.ping();
  }, 30_000);
  sock.on("pong", () => (alive = true));
  sock.on("open", () => {
    log(`connected to ${url}`);
    sock.send(JSON.stringify({ action: "auth", key: keyId, secret }));
  });
  sock.on("message", (raw) => {
    const heard = Date.now();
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
        log("NOT authorized: check her Alpaca keys on the dashboard");
        setStream("unauthorized");
      }
      return;
    }
    if (msg.stream !== "trade_updates" || paused) return;
    const ev = msg.data?.event;
    const o = msg.data?.order ?? {};
    if ((ev === "fill" || ev === "partial_fill") && SYMBOLS.has(o.symbol)) {
      log(`her ${ev}: ${o.side} ${msg.data?.qty ?? o.filled_qty} ${o.symbol} @ ${msg.data?.price ?? o.filled_avg_price}`);
      const f = { symbol: String(o.symbol), side: String(o.side), qty: Number(msg.data?.qty ?? o.filled_qty), price: Number(msg.data?.price ?? o.filled_avg_price), at: Date.parse(msg.data?.timestamp ?? "") || heard };
      void trigger(`${o.symbol} ${ev}`, heard, f);
    }
    // Her stop placed, moved or cancelled: the dashboard moves my take-profit to match (when that's switched on).
    else if (["new", "replaced", "canceled", "expired"].includes(ev) && /stop/.test(String(o.type ?? o.order_type ?? "")) && SYMBOLS.has(o.symbol)) {
      log(`her stop ${ev}: ${o.side} ${o.qty} ${o.symbol} stop ${o.stop_price}`);
      void trigger(`${o.symbol} stop ${ev}`, heard);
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
    // Her keys changed on the dashboard (or were removed): fetch them and reconnect with them.
    if (typeof body.keys === "string" && body.keys !== keysVersion) {
      const first = keysVersion === null;
      if ((await loadKeys()) || first) keysVersion = body.keys;
      if (!first) {
        log("her keys changed: reconnecting");
        backoff = 1000;
        if (ws) ws.close();
        else if (!paused) connect();
      }
    }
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

// ---- Schwab relay ----
const RELAY_PORT = Number(env("RELAY_PORT", "8080"));
const RELAY_HOSTS = new Set(env("RELAY_ALLOW", "api.schwabapi.com:443").split(",").map((h) => h.trim()));
function relayAuthOk(h) {
  const m = /^Bearer (\d{10,16})\.([0-9a-f]{64})$/.exec(String(h ?? ""));
  if (!m || Math.abs(Date.now() - Number(m[1])) > 120_000) return false;
  const want = crypto.createHmac("sha256", CRON).update(`schwab-relay:${m[1]}`).digest("hex");
  return crypto.timingSafeEqual(Buffer.from(want), Buffer.from(m[2]));
}
const relay = http.createServer((req, res) => {
  res.writeHead(req.url === "/health" ? 200 : 404).end(req.url === "/health" ? "ok" : "");
});
relay.on("connect", (req, client, head) => {
  const target = String(req.url ?? "");
  const authed = relayAuthOk(req.headers["proxy-authorization"]);
  if (!authed || !RELAY_HOSTS.has(target)) {
    log(`relay: refused CONNECT ${authed ? `to ${target} (not allowed)` : "(bad or old signature)"}`);
    client.end(authed ? "HTTP/1.1 403 Forbidden\r\n\r\n" : "HTTP/1.1 407 Proxy Authentication Required\r\n\r\n");
    return;
  }
  const i = target.lastIndexOf(":");
  let open = false;
  const up = net.connect(Number(target.slice(i + 1)), target.slice(0, i), () => {
    open = true;
    client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
    if (head?.length) up.write(head);
    up.pipe(client);
    client.pipe(up);
  });
  up.setTimeout(120_000, () => up.destroy());
  const done = () => {
    up.destroy();
    client.destroy();
  };
  up.on("error", (e) => {
    log(`relay: ${target} error: ${e.message}`);
    if (!open && !client.destroyed) client.end("HTTP/1.1 502 Bad Gateway\r\n\r\n");
  });
  up.on("close", done);
  client.on("error", done);
  client.on("close", done);
});
relay.listen(RELAY_PORT, () => log(`Schwab relay listening on port ${RELAY_PORT} (to ${[...RELAY_HOSTS].join(", ")})`));

log("mirror listener starting");
await checkPaused(); // also fetches her keys
if (!KEYS) await loadKeys();
connect();
setInterval(checkPaused, 60_000);
setInterval(positionCheck, CHECK_MS);
