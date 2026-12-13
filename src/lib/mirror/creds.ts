// Her Alpaca API keys, entered on the dashboard (Mirror → Her Alpaca account) instead of env vars.
// The secret is encrypted (AES-256-GCM) before it is stored; the key comes from MIRROR_CREDS_KEY, or NEXTAUTH_SECRET
// when that is not set, so the store alone can't reveal it. The secret is never sent back to the browser or logged.
import "server-only";
import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import { kv } from "../kv";

export const ALPACA_LIVE = "https://api.alpaca.markets";
export const ALPACA_PAPER = "https://paper-api.alpaca.markets";
export const streamUrlFor = (live: boolean) => (live ? "wss://api.alpaca.markets/stream" : "wss://paper-api.alpaca.markets/stream");

const K = "mirror:her-alpaca";

interface Stored {
  keyId: string;
  enc: string; // base64 iv(12) | tag(16) | ciphertext
  live: boolean;
  savedAt: number;
  account?: string; // her account number's last 4, from the test on save
}

export interface HerCreds {
  keyId: string;
  secret: string;
  live: boolean;
  savedAt: number;
  account?: string;
}

function cryptoKey(): Buffer {
  const base = process.env.MIRROR_CREDS_KEY || process.env.NEXTAUTH_SECRET;
  if (!base) throw new Error("Set MIRROR_CREDS_KEY (or NEXTAUTH_SECRET) to store her keys");
  return createHash("sha256").update(`mirror-creds:${base}`).digest();
}

function encrypt(plain: string): string {
  const iv = randomBytes(12);
  const c = createCipheriv("aes-256-gcm", cryptoKey(), iv);
  const body = Buffer.concat([c.update(plain, "utf8"), c.final()]);
  return Buffer.concat([iv, c.getAuthTag(), body]).toString("base64");
}

function decrypt(b64: string): string {
  const raw = Buffer.from(b64, "base64");
  const d = createDecipheriv("aes-256-gcm", cryptoKey(), raw.subarray(0, 12));
  d.setAuthTag(raw.subarray(12, 28));
  return Buffer.concat([d.update(raw.subarray(28)), d.final()]).toString("utf8");
}

async function read(): Promise<Stored | null> {
  const v = await kv().get<Stored | string>(K);
  if (!v) return null;
  return typeof v === "string" ? (JSON.parse(v) as Stored) : v;
}

/** Her keys from the dashboard, or null when none are saved (the env vars are used then). Throws if they can't be decrypted. */
export async function loadHerCreds(): Promise<HerCreds | null> {
  const s = await read();
  if (!s) return null;
  let secret: string;
  try {
    secret = decrypt(s.enc);
  } catch {
    throw new Error("Her saved Alpaca keys can't be decrypted (MIRROR_CREDS_KEY or NEXTAUTH_SECRET changed): enter them again");
  }
  return { keyId: s.keyId, secret, live: s.live, savedAt: s.savedAt, account: s.account };
}

/** What the dashboard may show: never the secret. */
export interface HerCredsView {
  source: "dashboard" | "env" | "none";
  live: boolean;
  keyIdEnd: string | null;
  account: string | null;
  savedAt: number | null;
}

export async function herCredsView(): Promise<HerCredsView> {
  const s = await read().catch(() => null);
  if (s) return { source: "dashboard", live: s.live, keyIdEnd: s.keyId.slice(-4), account: s.account ?? null, savedAt: s.savedAt };
  const envKey = process.env.ALPACA_KEY_ID;
  if (envKey && process.env.ALPACA_SECRET_KEY) return { source: "env", live: /\/\/api\.alpaca\.markets/.test(process.env.ALPACA_BASE_URL ?? ""), keyIdEnd: envKey.slice(-4), account: null, savedAt: null };
  return { source: "none", live: false, keyIdEnd: null, account: null, savedAt: null };
}

/** Ask Alpaca for the account these keys open, so a typo or a paper/live mix-up is caught before saving. */
export async function testAlpacaKeys(keyId: string, secret: string, live: boolean): Promise<{ ok: true; account: string; status: string } | { ok: false; error: string }> {
  // Local testing only: keys starting MOCK pass without calling Alpaca.
  if (process.env.MIRROR_ALPACA_MOCK === "1" && keyId.startsWith("MOCK")) return { ok: true, account: "0000", status: "ACTIVE" };
  try {
    const res = await fetch(`${live ? ALPACA_LIVE : ALPACA_PAPER}/v2/account`, {
      headers: { "APCA-API-KEY-ID": keyId, "APCA-API-SECRET-KEY": secret, Accept: "application/json" },
      cache: "no-store",
      signal: AbortSignal.timeout(10_000),
    });
    if (res.status === 401 || res.status === 403) {
      return { ok: false, error: `Alpaca refused these keys on its ${live ? "live" : "paper"} server. Check them, and that they are ${live ? "live" : "paper"} keys.` };
    }
    if (!res.ok) return { ok: false, error: `Alpaca answered ${res.status}` };
    const a = (await res.json()) as { account_number?: string; status?: string };
    return { ok: true, account: String(a.account_number ?? "").slice(-4), status: String(a.status ?? "") };
  } catch (e) {
    return { ok: false, error: `Could not reach Alpaca: ${(e as Error).message}` };
  }
}

export async function saveHerCreds(keyId: string, secret: string, live: boolean, account: string): Promise<void> {
  const v: Stored = { keyId, enc: encrypt(secret), live, savedAt: Date.now(), account };
  await kv().set(K, JSON.stringify(v));
}

export async function clearHerCreds(): Promise<void> {
  await kv().del(K);
}
