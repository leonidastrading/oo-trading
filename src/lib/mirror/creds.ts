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

export type Slot = "paper" | "live";

interface StoredKey {
  keyId: string;
  enc: string; // base64 iv(12) | tag(16) | ciphertext
  savedAt: number;
  account?: string; // her account number's last 4, from the test on save
}

/** Both of her accounts' keys, and which one the mirror copies. */
interface Stored {
  paper?: StoredKey;
  live?: StoredKey;
  active: Slot;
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
  if (!base) throw new Error("Set MIRROR_CREDS_KEY (or NEXTAUTH_SECRET) to store A-book keys");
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
  const v = await kv().get<Record<string, unknown> | string>(K);
  if (!v) return null;
  const o = (typeof v === "string" ? JSON.parse(v) : v) as Record<string, unknown>;
  // First version held one account: { keyId, enc, live, savedAt, account }.
  if (typeof o.keyId === "string") {
    const slot: Slot = o.live === true ? "live" : "paper";
    return { [slot]: { keyId: o.keyId, enc: String(o.enc), savedAt: Number(o.savedAt), account: o.account as string | undefined }, active: slot } as Stored;
  }
  const st = o as unknown as Stored;
  return st.paper || st.live ? st : null;
}

async function write(st: Stored | null): Promise<void> {
  if (!st || (!st.paper && !st.live)) await kv().del(K);
  else await kv().set(K, JSON.stringify(st));
}

/** The keys of the account the mirror copies, or null when none are saved (the env vars are used then). Throws if they can't be decrypted. */
export async function loadHerCreds(): Promise<HerCreds | null> {
  const st = await read();
  const k = st?.[st.active];
  if (!st || !k) return null;
  let secret: string;
  try {
    secret = decrypt(k.enc);
  } catch {
    throw new Error("A-book saved Alpaca keys can't be decrypted (MIRROR_CREDS_KEY or NEXTAUTH_SECRET changed): enter them again");
  }
  return { keyId: k.keyId, secret, live: st.active === "live", savedAt: k.savedAt, account: k.account };
}

/** What the dashboard may show: never the secret. */
export interface HerSlotView {
  keyIdEnd: string;
  account: string | null;
  savedAt: number;
}
export interface HerCredsView {
  /** Where the copied account's keys come from. */
  source: "dashboard" | "env" | "none";
  /** The copied account is live. */
  live: boolean;
  keyIdEnd: string | null;
  account: string | null;
  savedAt: number | null;
  /** Which saved account is copied (null = none saved here) and what each slot holds. */
  active: Slot | null;
  slots: Record<Slot, HerSlotView | null>;
}

const slotView = (k?: StoredKey): HerSlotView | null => (k ? { keyIdEnd: k.keyId.slice(-4), account: k.account ?? null, savedAt: k.savedAt } : null);

export async function herCredsView(): Promise<HerCredsView> {
  const st = await read().catch(() => null);
  const slots = { paper: slotView(st?.paper), live: slotView(st?.live) };
  const k = st?.[st.active];
  if (st && k) return { source: "dashboard", live: st.active === "live", keyIdEnd: k.keyId.slice(-4), account: k.account ?? null, savedAt: k.savedAt, active: st.active, slots };
  const envKey = process.env.ALPACA_KEY_ID;
  if (envKey && process.env.ALPACA_SECRET_KEY) return { source: "env", live: /\/\/api\.alpaca\.markets/.test(process.env.ALPACA_BASE_URL ?? ""), keyIdEnd: envKey.slice(-4), account: null, savedAt: null, active: null, slots };
  return { source: "none", live: false, keyIdEnd: null, account: null, savedAt: null, active: null, slots };
}

/** A version of the copied account's keys: changes when it is switched, replaced or removed. */
export async function herCredsVersion(): Promise<string> {
  const st = await read().catch(() => null);
  const k = st?.[st.active];
  return st && k ? `dashboard-${st.active}-${k.savedAt}` : "env";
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

/**
 * Save one account's keys. Returns whether the copied account changed: true when it is the copied one, or the
 * first keys saved (which then become the copied account).
 */
export async function saveHerCreds(slot: Slot, keyId: string, secret: string, account: string): Promise<boolean> {
  const st = (await read()) ?? { active: slot };
  const first = !st[st.active];
  st[slot] = { keyId, enc: encrypt(secret), savedAt: Date.now(), account };
  if (first) st.active = slot;
  await write(st);
  return st.active === slot;
}

/** Copy the other saved account. False if no keys are saved for it. */
export async function switchHerCreds(slot: Slot): Promise<boolean> {
  const st = await read();
  if (!st?.[slot]) return false;
  st.active = slot;
  await write(st);
  return true;
}

/** Remove one account's keys. Returns whether the copied account changed (it was the copied one). */
export async function clearHerCreds(slot: Slot): Promise<boolean> {
  const st = await read();
  if (!st?.[slot]) return false;
  delete st[slot];
  const changed = st.active === slot;
  if (changed) st.active = slot === "live" ? "paper" : "live";
  await write(st);
  return changed;
}
