// Phone alerts through ntfy (https://ntfy.sh): set ALERT_NTFY_URL to https://ntfy.sh/<a long random topic name>
// and subscribe to that topic in the ntfy app. Nothing is sent without it. Messages never carry keys or account numbers.
import "server-only";
import { after } from "next/server";
import { kv } from "./kv";

export function alertsConfigured(): boolean {
  return !!process.env.ALERT_NTFY_URL?.trim();
}

/**
 * Send an alert, at most once per `throttleMs` for the same key (across all instances). Never throws, and gives up
 * after 4 s, so it can't hold up an order.
 */
export async function alert(key: string, title: string, message: string, opts: { throttleMs?: number; high?: boolean } = {}): Promise<boolean> {
  const url = process.env.ALERT_NTFY_URL?.trim();
  if (!url) return false;
  try {
    if (!(await kv().set(`alert:${key}`, "1", { px: opts.throttleMs ?? 10 * 60_000, nx: true }))) return false;
    const res = await fetch(url, {
      method: "POST",
      body: message,
      headers: { Title: title.replace(/[^\x20-\x7e]/g, ""), Priority: opts.high ? "high" : "default", Tags: opts.high ? "rotating_light" : "warning" },
      cache: "no-store",
      signal: AbortSignal.timeout(4_000),
    });
    return res.ok;
  } catch {
    return false;
  }
}

/** Finish `p` after the response, so it never holds up an order or a retry; outside a request, just wait for it. */
export function inBackground(p: Promise<unknown>): Promise<void> {
  try {
    after(p);
    return Promise.resolve();
  } catch {
    return p.then(() => undefined);
  }
}

/** `alert` in the background (see inBackground). */
export const alertSoon = (...a: Parameters<typeof alert>): Promise<void> => inBackground(alert(...a));
