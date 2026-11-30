import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  verificationAge,
  tokenFingerprint,
  recordVerification,
  isVerificationFresh,
  clearVerificationCache,
  readVerifyCache,
  FRESH_MS,
  type VerifyCache,
} from "../../src/state/verify-cache";

const TTL_MS = FRESH_MS;
const EMAIL = "u@example.com";
const TOKEN = "tok-1";

describe("verify-cache — pure verificationAge", () => {
  const VERIFIED_AT = "2026-01-01T00:00:00.000Z";
  const base: VerifyCache = {
    v: 2,
    entries: { [tokenFingerprint(TOKEN)]: { verifiedAt: VERIFIED_AT, email: EMAIL } },
  };
  const at = (offsetMs: number) => new Date(Date.parse(VERIFIED_AT) + offsetMs);

  it("reports the age of a verification of this token", () => {
    expect(verificationAge(base, TOKEN, at(5000))).toBe(5000);
  });

  it("is a miss for a different token (account switch / forged credential)", () => {
    expect(verificationAge(base, "tok-2", at(0))).toBeNull();
  });

  it("is a miss for a null or malformed cache", () => {
    expect(verificationAge(null, TOKEN, new Date())).toBeNull();
    expect(
      verificationAge({ v: 2, entries: { [tokenFingerprint(TOKEN)]: { verifiedAt: "not-a-date", email: EMAIL } } }, TOKEN, new Date()),
    ).toBeNull();
  });

  it("a timestamp far in the FUTURE is unusable (tampered file / clock wound back)", () => {
    expect(verificationAge(base, TOKEN, at(-10 * 60 * 1000))).toBeNull();
  });

  it("a few minutes of clock skew counts as 'just verified'", () => {
    expect(verificationAge(base, TOKEN, at(-60 * 1000))).toBe(0);
  });

  it("fingerprints are stable, distinct, and don't contain the token", () => {
    expect(tokenFingerprint(TOKEN)).toBe(tokenFingerprint(TOKEN));
    expect(tokenFingerprint(TOKEN)).not.toBe(tokenFingerprint("tok-2"));
    expect(tokenFingerprint(TOKEN)).not.toContain(TOKEN);
  });
});

describe("verify-cache — fs round-trip (isolated $HOME)", () => {
  let home: string;
  let prevHome: string | undefined;

  beforeEach(() => {
    prevHome = process.env.HOME;
    home = mkdtempSync(join(tmpdir(), "transia-verify-"));
    process.env.HOME = home;
  });
  afterEach(() => {
    if (prevHome === undefined) delete process.env.HOME;
    else process.env.HOME = prevHome;
    rmSync(home, { recursive: true, force: true });
  });

  it("records a verification and reads it back as fresh", () => {
    expect(isVerificationFresh(TOKEN)).toBe(false); // nothing written yet
    recordVerification(TOKEN, EMAIL);
    expect(isVerificationFresh(TOKEN)).toBe(true);
    const cache = readVerifyCache();
    expect(cache?.v).toBe(2);
    const entry = cache!.entries[tokenFingerprint(TOKEN)];
    expect(entry.email).toBe(EMAIL);
    expect(Number.isNaN(Date.parse(entry.verifiedAt))).toBe(false);
  });

  it("clearVerificationCache removes the marker", () => {
    recordVerification(TOKEN, EMAIL);
    expect(isVerificationFresh(TOKEN)).toBe(true);
    clearVerificationCache();
    expect(isVerificationFresh(TOKEN)).toBe(false);
    expect(readVerifyCache()).toBeNull();
  });

  it("clearVerificationCache is a no-op when nothing was written", () => {
    expect(() => clearVerificationCache()).not.toThrow();
  });

  it("a recorded verification goes stale once the clock passes 72h", () => {
    recordVerification(TOKEN, EMAIL, new Date("2026-01-01T00:00:00.000Z"));
    expect(isVerificationFresh(TOKEN, new Date("2026-01-03T23:59:00.000Z"))).toBe(true); // < 72h
    expect(isVerificationFresh(TOKEN, new Date("2026-01-04T01:00:00.000Z"))).toBe(false); // > 72h
  });
});

describe("verify-cache — legacy v1 markers", () => {
  let home: string;
  let prevHome: string | undefined;
  beforeEach(() => {
    prevHome = process.env.HOME;
    home = mkdtempSync(join(tmpdir(), "transia-verify-v1-"));
    process.env.HOME = home;
  });
  afterEach(() => {
    if (prevHome === undefined) delete process.env.HOME;
    else process.env.HOME = prevHome;
    rmSync(home, { recursive: true, force: true });
  });

  it("an email-keyed v1 marker vouches for nothing (forces one re-verify)", async () => {
    const { mkdirSync, writeFileSync } = await import("node:fs");
    mkdirSync(join(home, ".transia"), { recursive: true });
    writeFileSync(
      join(home, ".transia", "verify-cache.json"),
      JSON.stringify({ v: 1, verifiedAt: new Date().toISOString(), email: EMAIL }),
    );
    expect(readVerifyCache()).toBeNull();
    expect(isVerificationFresh(TOKEN)).toBe(false);
  });
});
