# Mirror listener (Railway)

A small always-on process. It listens to her Alpaca account's `trade_updates` stream (paper or live). When a fill in an authorized ticker arrives, it calls `/api/mirror/poll?source=stream` right away, so the mirror reacts within seconds instead of waiting for the every-minute cron (which stays on as the backup).

It never places orders itself. All rules, sizing, modes and the kill switch stay in the Vercel app.

## Railway setup

- **New service:** from the GitHub repo, with root directory `listener`.
- **Start command:** `npm start` (Node 22 or newer).
- **Variables** (never commit them):
  - `CRON_SECRET`: the same as on Vercel.
  - Her keys: enter them on the dashboard (Mirror → Settings → Her Alpaca account). The listener fetches them from
    the dashboard, picks the paper or live stream to match, and reconnects within a minute when they change.
  - Fallback only, used when no keys are saved on the dashboard: `ALPACA_KEY_ID`, `ALPACA_SECRET_KEY` and
    `ALPACA_STREAM_URL` (default `wss://paper-api.alpaca.markets/stream`).
  - Optional: `MIRROR_POLL_URL` (default `https://oo-trading.vercel.app/api/mirror/poll`).
  - Optional: `MIRROR_CHECK_SECONDS` (default 5): how often it asks the dashboard to check every mirror position against hers and fix any difference.

## Schwab relay (backup route to Schwab)

The listener also runs a small relay so the dashboard can reach Schwab from Railway's address when Schwab's firewall
blocks Vercel's (or the other way round). It is an HTTPS tunnel to `api.schwabapi.com:443` only, signed with
`CRON_SECRET`: it passes encrypted bytes and can't read the requests, the Schwab login or the answers.

- **Railway:** service → Settings → Networking → **TCP Proxy**, target port `8080` (or `RELAY_PORT`). Railway shows
  an address like `something.proxy.rlwy.net:12345`.
- **Optional, Railway Pro:** **Static Outbound IPs** on the same service, so Schwab sees one address only we use.
- **Vercel env vars:**
  - `SCHWAB_RELAY_URL` = `http://<that TCP proxy address>` (turns the backup route on).
  - `SCHWAB_ROUTE` = `relay` to send through Railway first and fall back to Vercel; unset = Vercel first.
  - `ALERT_NTFY_URL` = `https://ntfy.sh/<long random topic>` for phone alerts (blocked requests, refused orders).
