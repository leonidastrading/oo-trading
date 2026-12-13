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
