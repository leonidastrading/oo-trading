# Mirror listener (Railway)

A small always-on process. It listens to her Alpaca paper account's `trade_updates` stream. When a TQQQ or SQQQ fill arrives, it calls `/api/mirror/poll?source=stream` right away, so the mirror reacts within seconds instead of waiting for the every-minute cron (which stays on as the backup).

It never places orders itself. All rules, sizing, modes and the kill switch stay in the Vercel app.

## Railway setup

- **New service:** from the GitHub repo, with root directory `listener`.
- **Start command:** `npm start` (Node 22 or newer).
- **Variables** (never commit them):
  - `ALPACA_KEY_ID` and `ALPACA_SECRET_KEY`: the same as on Vercel.
  - `CRON_SECRET`: the same as on Vercel.
  - Optional: `ALPACA_STREAM_URL` (default `wss://paper-api.alpaca.markets/stream`).
  - Optional: `MIRROR_POLL_URL` (default `https://oo-trading.vercel.app/api/mirror/poll`).
  - Optional: `MIRROR_CHECK_SECONDS` (default 5): how often it asks the dashboard to check every mirror position against hers and fix any difference.
