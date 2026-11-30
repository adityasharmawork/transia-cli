/**
 * Verification cache — records that the server confirmed a specific auth token,
 * so repeated commands within a 72h window don't re-hit `POST /api/auth/verify`,
 * and so a recently-verified login keeps working offline for a bounded grace.
 *
 * Stored next to the credentials (`~/.transia/verify-cache.json`, mode 0600,
 * `homedir()`-based so tests isolate via `$HOME`). It is keyed by a FINGERPRINT
 * of the token (sha256 prefix — never the token itself), so a marker written for
 * one login can't vouch for another (a forged credential, a different
 * TRANSIA_TOKEN, an account switch). It is a cache, not an authority: without a
 * marker for THIS token the CLI must reach the server (audit BS-7).
 */

import { readFileSync, writeFileSync, mkdirSync, existsSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";
import { createHash } from "node:crypto";

/** Trust a server confirmation for this long before re-verifying online. */
export const FRESH_MS = 72 * 60 * 60 * 1000;
/** When the server can't be reached, allow work for this long after the last confirmation. */
export const OFFLINE_GRACE_MS = 7 * 24 * 60 * 60 * 1000;

/** Tolerate a clock stepped back this far (NTP) after a confirmation. */
const CLOCK_SKEW_MS = 5 * 60 * 1000;
/** Keep confirmations for at most this many logins (saved login, CI tokens, …). */
const MAX_ENTRIES = 8;

export interface VerifyEntry {
  /** ISO-8601 timestamp of the last successful server verification. */
  verifiedAt: string;
  /** Account the verification was for (display only). */
  email: string;
}

export interface VerifyCache {
  v: 2;
  /** Keyed by the sha256 fingerprint of the verified token — never the token itself. */
  entries: Record<string, VerifyEntry>;
}

function transiaDir(): string {
  return join(homedir(), ".transia");
}

function cachePath(): string {
  return join(transiaDir(), "verify-cache.json");
}

/** A non-reversible fingerprint of an auth token (enough to tell tokens apart). */
export function tokenFingerprint(token: string): string {
  return createHash("sha256").update(`transia-verify|${token}`).digest("hex").slice(0, 32);
}

/**
 * Pure: how long ago (ms) the server confirmed `token`, per `cache`, or null if
 * there's no usable confirmation for this token. A timestamp slightly in the
 * future (clock stepped back) counts as "just now"; one further ahead (tampered
 * file / clock wound back) is unusable — it must never extend trust.
 */
export function verificationAge(
  cache: VerifyCache | null,
  token: string,
  now: Date = new Date(),
): number | null {
  const entry = cache?.entries[tokenFingerprint(token)];
  if (!entry) return null;
  const verifiedAt = Date.parse(entry.verifiedAt);
  if (Number.isNaN(verifiedAt)) return null;
  const age = now.getTime() - verifiedAt;
  if (age < -CLOCK_SKEW_MS) return null;
  return Math.max(0, age);
}

export function readVerifyCache(): VerifyCache | null {
  const path = cachePath();
  if (!existsSync(path)) return null;
  try {
    const data = JSON.parse(readFileSync(path, "utf-8"));
    if (data && data.v === 2 && data.entries && typeof data.entries === "object") {
      const entries: Record<string, VerifyEntry> = {};
      for (const [fp, e] of Object.entries(data.entries as Record<string, unknown>)) {
        const entry = e as Partial<VerifyEntry> | null;
        if (entry && typeof entry.verifiedAt === "string" && typeof entry.email === "string") {
          entries[fp] = { verifiedAt: entry.verifiedAt, email: entry.email };
        }
      }
      return { v: 2, entries };
    }
    // v1 (email-keyed) markers aren't bound to a token: ignored → one re-verify.
    return null;
  } catch {
    return null;
  }
}

function writeVerifyCache(cache: VerifyCache): void {
  try {
    if (Object.keys(cache.entries).length === 0) {
      clearVerificationCache();
      return;
    }
    mkdirSync(transiaDir(), { recursive: true, mode: 0o700 });
    writeFileSync(cachePath(), JSON.stringify(cache), { mode: 0o600 });
  } catch {
    // A cache write failure (e.g. read-only HOME) must never block the command.
  }
}

/**
 * Record a successful server verification of `token`, keeping other logins'
 * confirmations (a CI token mustn't evict the saved login's). Best-effort.
 */
export function recordVerification(token: string, email: string, now: Date = new Date()): void {
  const entries = { ...(readVerifyCache()?.entries ?? {}) };
  entries[tokenFingerprint(token)] = { verifiedAt: now.toISOString(), email };
  const newest = Object.entries(entries)
    .sort(([, a], [, b]) => Date.parse(b.verifiedAt) - Date.parse(a.verifiedAt))
    .slice(0, MAX_ENTRIES);
  writeVerifyCache({ v: 2, entries: Object.fromEntries(newest) });
}

/** Drop the confirmation for one token (the server just rejected it). Best-effort. */
export function forgetVerification(token: string): void {
  const cache = readVerifyCache();
  if (!cache) return;
  const fp = tokenFingerprint(token);
  if (!(fp in cache.entries)) return;
  const { [fp]: _dropped, ...rest } = cache.entries;
  writeVerifyCache({ v: 2, entries: rest });
}

/** Is there a fresh (< FRESH_MS) server confirmation of `token`? */
export function isVerificationFresh(token: string, now: Date = new Date()): boolean {
  const age = verificationAge(readVerifyCache(), token, now);
  return age !== null && age < FRESH_MS;
}

/** Drop every confirmation (logout). Best-effort. */
export function clearVerificationCache(): void {
  const path = cachePath();
  try {
    if (existsSync(path)) unlinkSync(path);
  } catch {
    // Best-effort.
  }
}
