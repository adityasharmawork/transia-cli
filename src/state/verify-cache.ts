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

export interface VerifyCache {
  v: 2;
  /** ISO-8601 timestamp of the last successful server verification. */
  verifiedAt: string;
  /** Account the verification was for (display only). */
  email: string;
  /** sha256 fingerprint of the verified token — never the token itself. */
  token: string;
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
 * the cache isn't for this token or is unusable. A FUTURE timestamp (tampered
 * file / clock moved back) is unusable — it must never extend trust.
 */
export function verificationAge(
  cache: VerifyCache | null,
  token: string,
  now: Date = new Date(),
): number | null {
  if (!cache || cache.token !== tokenFingerprint(token)) return null;
  const verifiedAt = Date.parse(cache.verifiedAt);
  if (Number.isNaN(verifiedAt)) return null;
  const age = now.getTime() - verifiedAt;
  return age >= 0 ? age : null;
}

export function readVerifyCache(): VerifyCache | null {
  const path = cachePath();
  if (!existsSync(path)) return null;
  try {
    const data = JSON.parse(readFileSync(path, "utf-8"));
    if (
      data &&
      data.v === 2 &&
      typeof data.verifiedAt === "string" &&
      typeof data.email === "string" &&
      typeof data.token === "string"
    ) {
      return data as VerifyCache;
    }
    // v1 (email-keyed) markers aren't bound to a token: ignored → one re-verify.
    return null;
  } catch {
    return null;
  }
}

/** Record a successful server verification of `token`. Best-effort — a failed write never blocks. */
export function recordVerification(token: string, email: string, now: Date = new Date()): void {
  const payload: VerifyCache = {
    v: 2,
    verifiedAt: now.toISOString(),
    email,
    token: tokenFingerprint(token),
  };
  try {
    mkdirSync(transiaDir(), { recursive: true, mode: 0o700 });
    writeFileSync(cachePath(), JSON.stringify(payload), { mode: 0o600 });
  } catch {
    // A cache write failure (e.g. read-only HOME) must never block the command.
  }
}

/** Is there a fresh (< FRESH_MS) server confirmation of `token`? */
export function isVerificationFresh(token: string, now: Date = new Date()): boolean {
  const age = verificationAge(readVerifyCache(), token, now);
  return age !== null && age < FRESH_MS;
}

/** Drop the cache (logout, or a definitive server rejection). Best-effort. */
export function clearVerificationCache(): void {
  const path = cachePath();
  try {
    if (existsSync(path)) unlinkSync(path);
  } catch {
    // Best-effort.
  }
}
