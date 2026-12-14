// The Schwab backup route end to end: the real listener relay (listener/index.mjs) in a child process, a local
// HTTPS server standing in for Schwab, and schwabFetch choosing and falling back between the two routes.
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, readFileSync } from "node:fs";
import https from "node:https";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

import { isFirewallBlock, notSent, routeOrder, schwabFetch } from "../src/lib/schwab/net";

const SECRET = "relay-test-secret";
let server: https.Server;
let listener: ChildProcess;
let base = "";
let relayUrl = "";
let flaky = 0;
const seen: { path: string; method: string; body: string }[] = [];

const freePort = () =>
  new Promise<number>((resolve) => {
    const s = https.createServer().listen(0, () => {
      const p = (s.address() as AddressInfo).port;
      s.close(() => resolve(p));
    });
  });

beforeAll(async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "relay-"));
  execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", `${dir}/k.pem`, "-out", `${dir}/c.pem`, "-days", "1", "-subj", "/CN=localhost"], { stdio: "ignore" });
  process.env.NODE_TLS_REJECT_UNAUTHORIZED = "0"; // the stand-in's self-signed certificate
  server = https.createServer({ key: readFileSync(`${dir}/k.pem`), cert: readFileSync(`${dir}/c.pem`) }, (req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      seen.push({ path: req.url ?? "", method: req.method ?? "", body });
      if (req.url === "/flaky" && flaky++ === 0) {
        res.writeHead(403, { "Content-Type": "text/html" }).end("<HTML><HEAD><TITLE>Access Denied</TITLE></HEAD><BODY><H1>Access Denied</H1>You don't have permission to access</BODY></HTML>");
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json", Location: "/v1/accounts/x/orders/123" }).end(JSON.stringify({ ok: true, path: req.url }));
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  const port = (server.address() as AddressInfo).port;
  base = `https://localhost:${port}`;
  const relayPort = await freePort();
  relayUrl = `http://127.0.0.1:${relayPort}`;
  listener = spawn(process.execPath, [path.resolve(__dirname, "../listener/index.mjs")], {
    env: { ...process.env, CRON_SECRET: SECRET, RELAY_PORT: String(relayPort), RELAY_ALLOW: `localhost:${port}`, MIRROR_POLL_URL: "http://127.0.0.1:9/poll", MIRROR_CHECK_SECONDS: "3600" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  await new Promise<void>((resolve, reject) => {
    const t = setTimeout(() => reject(new Error("relay didn't start")), 10_000);
    listener.stdout!.on("data", (d: Buffer) => {
      if (d.toString().includes("Schwab relay listening")) {
        clearTimeout(t);
        resolve();
      }
    });
  });
}, 30_000);

afterAll(() => {
  listener?.kill();
  server?.close();
});

const init = (method = "GET", body?: string) => ({ method, headers: { Authorization: "Bearer t", Accept: "application/json" }, body, timeoutMs: 5_000 });
const withEnv = async <T>(env: Record<string, string | undefined>, fn: () => Promise<T>): Promise<T> => {
  const old = Object.fromEntries(Object.keys(env).map((k) => [k, process.env[k]]));
  Object.assign(process.env, env);
  for (const [k, v] of Object.entries(env)) if (v === undefined) delete process.env[k];
  try {
    return await fn();
  } finally {
    for (const [k, v] of Object.entries(old)) if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
};

describe("Schwab routes", () => {
  it("rules: firewall page, not-sent errors, route order", () => {
    expect(isFirewallBlock(403, "<HTML><TITLE>Access Denied</TITLE>")).toBe(true);
    expect(isFirewallBlock(403, '{"errors":[{"title":"Forbidden"}]}')).toBe(false);
    expect(isFirewallBlock(401, "Access Denied")).toBe(false);
    expect(notSent({ message: "fetch failed", cause: { code: "ECONNREFUSED" } })).toBe(true);
    expect(notSent(new Error("Proxy response (407) !== 200 when HTTP Tunneling"))).toBe(true);
    expect(notSent({ message: "fetch failed", cause: { code: "ECONNRESET" } })).toBe(false);
    expect(notSent(new DOMException("The operation was aborted due to timeout", "TimeoutError"))).toBe(false);
    expect(routeOrder(undefined, "relay")).toEqual(["direct"]);
    expect(routeOrder("http://r:1", undefined)).toEqual(["direct", "relay"]);
    expect(routeOrder("http://r:1", "relay")).toEqual(["relay", "direct"]);
  });

  it("sends through the relay (an order POST, with its body and the order id back)", async () => {
    const r = await withEnv({ SCHWAB_RELAY_URL: relayUrl, SCHWAB_ROUTE: "relay", CRON_SECRET: SECRET }, () => schwabFetch(`${base}/orders`, init("POST", '{"qty":100}')));
    expect(r.route).toBe("relay");
    expect(r.status).toBe(200);
    expect(r.headers.get("location")).toContain("/orders/123");
    expect(seen.at(-1)).toMatchObject({ path: "/orders", method: "POST", body: '{"qty":100}' });
  });

  it("firewall block on the first route: the same request goes out by the other one", async () => {
    flaky = 0;
    const n = seen.length;
    const r = await withEnv({ SCHWAB_RELAY_URL: relayUrl, SCHWAB_ROUTE: undefined, CRON_SECRET: SECRET }, () => schwabFetch(`${base}/flaky`, init("POST", "{}")));
    expect(r.route).toBe("relay");
    expect(r.status).toBe(200);
    expect(seen.length - n).toBe(2); // blocked once (never reached the API), then sent once
  });

  it("relay down or refusing: an order falls back to direct (it never left)", async () => {
    const down = await withEnv({ SCHWAB_RELAY_URL: "http://127.0.0.1:9", SCHWAB_ROUTE: "relay", CRON_SECRET: SECRET }, () => schwabFetch(`${base}/orders`, init("POST", "{}")));
    expect(down.route).toBe("direct");
    const badSig = await withEnv({ SCHWAB_RELAY_URL: relayUrl, SCHWAB_ROUTE: "relay", CRON_SECRET: "wrong" }, () => schwabFetch(`${base}/orders`, init("POST", "{}")));
    expect(badSig.route).toBe("direct");
  });

  it("no relay set up: direct only, and a block is returned as is", async () => {
    flaky = 0;
    const r = await withEnv({ SCHWAB_RELAY_URL: undefined }, () => schwabFetch(`${base}/flaky`, init()));
    expect(r.route).toBe("direct");
    expect(r.status).toBe(403);
  });
});
