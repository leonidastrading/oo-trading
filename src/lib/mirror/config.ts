// Inverse mirror settings, all from env vars (secrets are never stored or logged). Validated on every use:
// a missing or malformed value stops the mirror with a message that names it.
import "server-only";
import type { SizingConfig, SizingMode } from "./logic";

export type MirrorMode = "dry_run" | "approve" | "auto";
export const MIRROR_MODES: MirrorMode[] = ["dry_run", "approve", "auto"];

export interface MirrorConfig {
  enabled: boolean;
  envMode: MirrorMode;
  alpacaBase: string;
  alpacaKeyId: string;
  alpacaSecret: string;
  sizing: SizingConfig;
  maxOrdersPerDay: number;
}

export class MirrorConfigError extends Error {}

function num(name: string, fallback: number, opts: { int?: boolean; min?: number } = {}): number {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === "") return fallback;
  const v = Number(raw);
  if (!Number.isFinite(v) || (opts.int && !Number.isInteger(v)) || (opts.min !== undefined && v < opts.min)) {
    throw new MirrorConfigError(`${name} must be ${opts.int ? "a whole number" : "a number"}${opts.min !== undefined ? ` ≥ ${opts.min}` : ""} (got "${raw}")`);
  }
  return v;
}

/** Read and check every mirror env var. Throws MirrorConfigError naming the first problem. */
export function mirrorConfig(): MirrorConfig {
  const missing = ["ALPACA_KEY_ID", "ALPACA_SECRET_KEY", "CRON_SECRET"].filter((k) => !process.env[k]);
  if (missing.length) throw new MirrorConfigError(`Missing env var${missing.length > 1 ? "s" : ""}: ${missing.join(", ")}`);
  const sizingRaw = (process.env.MIRROR_SIZING || "shares").trim();
  if (!["shares", "multiplier", "match", "fixed_dollars"].includes(sizingRaw)) throw new MirrorConfigError(`MIRROR_SIZING must be shares, multiplier, match or fixed_dollars (got "${sizingRaw}")`);
  const modeRaw = (process.env.MIRROR_MODE || "dry_run").trim();
  if (!MIRROR_MODES.includes(modeRaw as MirrorMode)) throw new MirrorConfigError(`MIRROR_MODE must be dry_run, approve or auto (got "${modeRaw}")`);
  const enabledRaw = (process.env.MIRROR_ENABLED ?? "true").trim().toLowerCase();
  if (!["true", "false", ""].includes(enabledRaw)) throw new MirrorConfigError(`MIRROR_ENABLED must be true or false (got "${process.env.MIRROR_ENABLED}")`);
  const base = (process.env.ALPACA_BASE_URL || "https://paper-api.alpaca.markets").replace(/\/+$/, "");
  if (!/^https:\/\//.test(base)) throw new MirrorConfigError("ALPACA_BASE_URL must start with https://");
  return {
    enabled: enabledRaw !== "false",
    envMode: modeRaw as MirrorMode,
    alpacaBase: base,
    alpacaKeyId: process.env.ALPACA_KEY_ID!,
    alpacaSecret: process.env.ALPACA_SECRET_KEY!,
    sizing: {
      mode: sizingRaw as SizingMode,
      shares: num("MIRROR_SHARES", 1, { int: true, min: 1 }),
      ratio: num("MIRROR_RATIO", 1, { min: 0 }),
      multiplier: num("MIRROR_MULTIPLIER", 1, { min: 0 }),
      fixedDollars: num("MIRROR_FIXED_DOLLARS", 500, { min: 0 }),
      maxOrderDollars: num("MAX_ORDER_DOLLARS", 1000, { min: 0 }),
      maxPositionDollars: num("MAX_POSITION_DOLLARS", 5000, { min: 0 }),
    },
    maxOrdersPerDay: num("MAX_ORDERS_PER_DAY", 20, { int: true, min: 0 }),
  };
}

/** Bearer CRON_SECRET (Vercel Cron sends it) or ?key=CRON_SECRET (for an outside scheduler). */
export function mirrorCronAuthorized(authHeader: string | null, keyParam: string | null): boolean {
  const secret = process.env.CRON_SECRET;
  if (!secret) return false;
  const given = authHeader?.replace(/^Bearer\s+/i, "").trim() || keyParam || "";
  if (given.length !== secret.length) return false;
  let diff = 0;
  for (let i = 0; i < secret.length; i++) diff |= secret.charCodeAt(i) ^ given.charCodeAt(i);
  return diff === 0;
}
