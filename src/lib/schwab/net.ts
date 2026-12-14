// Every request to Schwab goes out here, by one of two routes:
//   direct: from Vercel's servers (shared addresses);
//   relay:  through the Railway listener (SCHWAB_RELAY_URL), as an HTTPS tunnel: the relay only passes encrypted
//           bytes to api.schwabapi.com and never sees the request, the login or the answer.
// When Schwab's firewall blocks one route ("Access Denied"), the same request goes out at once by the other.
// A request is only re-sent when it can't have reached Schwab (firewall page, or no connection made), or when
// it is a read, so an order is never sent twice.
import "server-only";
import { createHmac } from "node:crypto";
import { fetch as undiciFetch, ProxyAgent } from "undici";
import { alert, inBackground } from "../alerts";
import { kv } from "../kv";

export type SchwabRoute = "direct" | "relay";

export interface SchwabResponse {
  status: number;
  ok: boolean;
  statusText: string;
  headers: Headers;
  text: string;
  route: SchwabRoute;
}

interface Init {
  method: string;
  headers: Record<string, string>;
  body?: string;
  timeoutMs: number;
}

/** The firewall's "Access Denied" page in front of Schwab's API (not an answer from the API itself). */
export function isFirewallBlock(status: number, text: string): boolean {
  return status === 403 && /access denied|you don't have permission to access/i.test(text.slice(0, 2000));
}

/** Errors where no connection to Schwab (or to the relay) was made, so nothing reached Schwab. */
export function notSent(e: unknown): boolean {
  // Walk the error and its causes (fetch wraps the real reason a few levels down).
  for (let x = e as { message?: string; code?: string; cause?: unknown } | undefined, i = 0; x && i < 6; x = x.cause as typeof x, i++) {
    if (["ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN", "EHOSTUNREACH", "ENETUNREACH", "UND_ERR_CONNECT_TIMEOUT"].includes(String(x.code ?? ""))) return true;
    if (/proxy response|http tunneling/i.test(String(x.message ?? ""))) return true;
  }
  return false;
}

/** Routes in the order to try: the preferred one (SCHWAB_ROUTE) first, the other as the backup. */
export function routeOrder(relayUrl: string | undefined, prefer: string | undefined): SchwabRoute[] {
  if (!relayUrl) return ["direct"];
  return prefer === "relay" ? ["relay", "direct"] : ["direct", "relay"];
}

let agent: { a: ProxyAgent; at: number; url: string } | null = null;
/** Tunnels through the relay, signed with CRON_SECRET (the stamp is good for 2 minutes; a fresh one every 30 s). */
function relayAgent(url: string): ProxyAgent {
  if (agent && agent.url === url && Date.now() - agent.at < 30_000) return agent.a;
  const secret = process.env.CRON_SECRET;
  if (!secret) throw new Error("Missing env var CRON_SECRET (signs requests to the Schwab relay)");
  const t = String(Date.now());
  const sig = createHmac("sha256", secret).update(`schwab-relay:${t}`).digest("hex");
  const old = agent?.a;
  agent = { a: new ProxyAgent({ uri: url, token: `Bearer ${t}.${sig}` }), at: Date.now(), url };
  void old?.close().catch(() => undefined); // finishes its requests in flight first
  return agent.a;
}

async function once(route: SchwabRoute, url: string, init: Init): Promise<SchwabResponse> {
  const signal = AbortSignal.timeout(init.timeoutMs);
  const res =
    route === "relay"
      ? await undiciFetch(url, { method: init.method, headers: init.headers, body: init.body, signal, dispatcher: relayAgent(process.env.SCHWAB_RELAY_URL!.trim()) })
      : await fetch(url, { method: init.method, headers: init.headers, body: init.body, signal, cache: "no-store" });
  const text = await res.text();
  return { status: res.status, ok: res.ok, statusText: res.statusText, headers: res.headers as Headers, text, route };
}

const ROUTE_NAME: Record<SchwabRoute, string> = { direct: "from Vercel", relay: "through the Railway relay" };
const blocked: Partial<Record<SchwabRoute, number>> = {}; // this instance saw a block on that route (for the "working again" note)

async function noteBlock(route: SchwabRoute, what: string, backup: SchwabRoute | null) {
  blocked[route] = Date.now();
  await kv().set(`schwab:blocked:${route}`, String(Date.now()), { px: 15 * 60_000 }).catch(() => undefined);
  await alert(
    `schwab-block-${route}`,
    "Schwab firewall blocked a request",
    `Schwab's firewall refused a request ${ROUTE_NAME[route]} (${what}). ${backup ? `Retried ${ROUTE_NAME[backup]}.` : process.env.SCHWAB_RELAY_URL ? "" : "No backup route is set up (SCHWAB_RELAY_URL)."}`,
    { throttleMs: 15 * 60_000 },
  );
}

async function noteOk(route: SchwabRoute) {
  if (!blocked[route]) return;
  delete blocked[route];
  await kv().del(`schwab:blocked:${route}`).catch(() => undefined);
  await alert(`schwab-ok-${route}`, "Schwab reachable again", `Schwab answered normally ${ROUTE_NAME[route]} again.`, { throttleMs: 15 * 60_000 });
}

/** Send one request to Schwab, by the preferred route and, if that's blocked or unreachable, by the other. */
export async function schwabFetch(url: string, init: Init): Promise<SchwabResponse> {
  const routes = routeOrder(process.env.SCHWAB_RELAY_URL?.trim() || undefined, process.env.SCHWAB_ROUTE?.trim());
  const read = init.method === "GET";
  const what = `${init.method} ${new URL(url).pathname.replace(/\/accounts\/[^/]+/, "/accounts/…")}`;
  for (let i = 0; i < routes.length; i++) {
    const route = routes[i];
    const backup = routes[i + 1] ?? null;
    try {
      const r = await once(route, url, init);
      if (isFirewallBlock(r.status, r.text)) {
        await inBackground(noteBlock(route, what, backup));
        if (backup) continue;
        return r;
      }
      if (blocked[route]) await inBackground(noteOk(route));
      return r;
    } catch (e) {
      // A read is safe to repeat; anything else only if it never left (no connection made).
      if (backup && (read || notSent(e))) continue;
      throw e;
    }
  }
  throw new Error("unreachable");
}

/** One request by one given route, nothing else (no fallback, no alerts): for the route check page. */
export async function schwabFetchVia(route: SchwabRoute, url: string, init: Init): Promise<SchwabResponse> {
  if (route === "relay" && !process.env.SCHWAB_RELAY_URL?.trim()) throw new Error("SCHWAB_RELAY_URL isn't set");
  return once(route, url, init);
}
