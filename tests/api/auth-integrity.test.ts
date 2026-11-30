import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// R6 (audit BS-7 + TRANSIA_TOKEN bypass): every command requires an account the
// server has actually confirmed. A local credential alone (forgeable — its key is
// derived from public machine values) or an arbitrary TRANSIA_TOKEN is not
// enough: offline use is allowed only within a bounded grace after a successful
// server verification of THAT token.

vi.mock("../../src/state/credentials", () => ({ loadCredentials: vi.fn() }));
vi.mock("../../src/api/client", () => ({ verifyAuth: vi.fn() }));

import { requireAuth } from "../../src/api/auth-guard";
import { loadCredentials } from "../../src/state/credentials";
import { verifyAuth } from "../../src/api/client";
import { recordVerification, readVerifyCache } from "../../src/state/verify-cache";
import { TransiaError, ExitCode } from "../../src/utils/errors";

const mockLoad = vi.mocked(loadCredentials);
const mockVerify = vi.mocked(verifyAuth);

const CREDS = { authToken: "tok-A", email: "u@example.test", apiUrl: "https://transia.dev" };
const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
const ago = (ms: number) => new Date(Date.now() - ms);
const offline = () => new TransiaError(ExitCode.NETWORK_ERROR, "Could not reach the API");

describe("R6 — offline grace is bounded and needs a prior verification of this token", () => {
  let home: string;
  let prevHome: string | undefined;

  beforeEach(() => {
    vi.clearAllMocks();
    delete process.env.TRANSIA_TOKEN;
    prevHome = process.env.HOME;
    home = mkdtempSync(join(tmpdir(), "transia-r6-"));
    process.env.HOME = home;
  });
  afterEach(() => {
    delete process.env.TRANSIA_TOKEN;
    if (prevHome === undefined) delete process.env.HOME;
    else process.env.HOME = prevHome;
    rmSync(home, { recursive: true, force: true });
  });

  it("BS-7: a never-verified credential gets NO offline grace", async () => {
    mockLoad.mockReturnValue(CREDS);
    mockVerify.mockRejectedValue(offline());
    await expect(requireAuth()).rejects.toMatchObject({ code: ExitCode.NETWORK_ERROR });
  });

  it("a token verified 5 days ago may proceed offline", async () => {
    mockLoad.mockReturnValue(CREDS);
    recordVerification(CREDS.authToken, CREDS.email, ago(5 * DAY));
    mockVerify.mockRejectedValue(offline());
    await expect(requireAuth()).resolves.toBeUndefined();
  });

  it("a token last verified 8 days ago may NOT proceed offline", async () => {
    mockLoad.mockReturnValue(CREDS);
    recordVerification(CREDS.authToken, CREDS.email, ago(8 * DAY));
    mockVerify.mockRejectedValue(offline());
    await expect(requireAuth()).rejects.toMatchObject({ code: ExitCode.NETWORK_ERROR });
  });

  it("a verification recorded for ANOTHER token doesn't vouch for this one (forged credential)", async () => {
    recordVerification("tok-real", CREDS.email, ago(HOUR)); // same email, different token
    mockLoad.mockReturnValue(CREDS);
    mockVerify.mockRejectedValue(offline());
    await expect(requireAuth()).rejects.toMatchObject({ code: ExitCode.NETWORK_ERROR });
    expect(mockVerify).toHaveBeenCalledTimes(1); // the foreign marker didn't skip the check
  });

  it("the cache never stores the token itself", async () => {
    recordVerification(CREDS.authToken, CREDS.email);
    expect(JSON.stringify(readVerifyCache())).not.toContain(CREDS.authToken);
  });

  it("a fresh (<72h) verification of this token skips the network", async () => {
    mockLoad.mockReturnValue(CREDS);
    recordVerification(CREDS.authToken, CREDS.email, ago(10 * HOUR));
    await expect(requireAuth()).resolves.toBeUndefined();
    expect(mockVerify).not.toHaveBeenCalled();
  });

  it("a definitive rejection drops the cached verification (no grace afterwards)", async () => {
    mockLoad.mockReturnValue(CREDS);
    recordVerification(CREDS.authToken, CREDS.email, ago(4 * DAY)); // stale → re-verify
    mockVerify.mockRejectedValueOnce(
      new TransiaError(ExitCode.AUTH_ERROR, "Authentication failed.", { status: 401 }),
    );
    await expect(requireAuth()).rejects.toMatchObject({ code: ExitCode.AUTH_ERROR });
    // Next run is offline: the 4-day-old marker must be gone, so no grace.
    mockVerify.mockRejectedValueOnce(offline());
    await expect(requireAuth()).rejects.toMatchObject({ code: ExitCode.NETWORK_ERROR });
  });

  it("server says invalid → expired, and the marker is dropped", async () => {
    mockLoad.mockReturnValue(CREDS);
    recordVerification(CREDS.authToken, CREDS.email, ago(4 * DAY));
    mockVerify.mockResolvedValue({ valid: false, email: CREDS.email });
    await expect(requireAuth()).rejects.toThrow(/session expired/i);
    expect(readVerifyCache()).toBeNull();
  });
});

describe("R6 — TRANSIA_TOKEN must be a real token for every command", () => {
  let home: string;
  let prevHome: string | undefined;

  beforeEach(() => {
    vi.clearAllMocks();
    prevHome = process.env.HOME;
    home = mkdtempSync(join(tmpdir(), "transia-r6-tok-"));
    process.env.HOME = home;
  });
  afterEach(() => {
    delete process.env.TRANSIA_TOKEN;
    if (prevHome === undefined) delete process.env.HOME;
    else process.env.HOME = prevHome;
    rmSync(home, { recursive: true, force: true });
  });

  it("an arbitrary TRANSIA_TOKEN is checked with the server (was: accepted for local commands)", async () => {
    mockLoad.mockReturnValue(null);
    process.env.TRANSIA_TOKEN = "anything";
    mockVerify.mockRejectedValue(
      new TransiaError(ExitCode.AUTH_ERROR, "Authentication failed.", { status: 401 }),
    );
    // The old "local" mode (status/reset/apply/setup/widget) accepted ANY value.
    await expect((requireAuth as (m?: string) => Promise<void>)("local")).rejects.toMatchObject({
      code: ExitCode.AUTH_ERROR,
    });
    expect(mockVerify).toHaveBeenCalledTimes(1);
  });

  it("a verified TRANSIA_TOKEN is cached under its own fingerprint", async () => {
    mockLoad.mockReturnValue(CREDS);
    process.env.TRANSIA_TOKEN = "ci-tok";
    mockVerify.mockResolvedValue({ valid: true, email: "ci@example.test" });
    await requireAuth();
    await requireAuth();
    expect(mockVerify).toHaveBeenCalledTimes(1); // second run trusted the fresh marker
  });

  it("the stored credential's fresh marker doesn't vouch for a different TRANSIA_TOKEN", async () => {
    mockLoad.mockReturnValue(CREDS);
    recordVerification(CREDS.authToken, CREDS.email);
    process.env.TRANSIA_TOKEN = "ci-tok";
    mockVerify.mockResolvedValue({ valid: true, email: "ci@example.test" });
    await requireAuth();
    expect(mockVerify).toHaveBeenCalledTimes(1);
  });
});

describe("R6 review — error classification, env token, skew, multi-login cache", () => {
  let home: string;
  let prevHome: string | undefined;
  beforeEach(() => {
    vi.clearAllMocks();
    delete process.env.TRANSIA_TOKEN;
    prevHome = process.env.HOME;
    home = mkdtempSync(join(tmpdir(), "transia-r6-rev-"));
    process.env.HOME = home;
  });
  afterEach(() => {
    delete process.env.TRANSIA_TOKEN;
    if (prevHome === undefined) delete process.env.HOME;
    else process.env.HOME = prevHome;
    rmSync(home, { recursive: true, force: true });
  });

  const httpErr = (status: number) =>
    new TransiaError(ExitCode.NETWORK_ERROR, `API error (${status}): blocked`, { status });

  it("#1 a 403/404/407 from a proxy or bad deploy is NOT a verdict: the grace still applies", async () => {
    mockLoad.mockReturnValue(CREDS);
    for (const status of [403, 404, 407, 408, 429]) {
      recordVerification(CREDS.authToken, CREDS.email, ago(4 * DAY));
      mockVerify.mockRejectedValueOnce(httpErr(status));
      await expect(requireAuth(), String(status)).resolves.toBeUndefined();
      expect(readVerifyCache(), String(status)).not.toBeNull(); // not wiped
    }
  });

  it("#3 with no grace, the failure names the real cause (not just 'check your connection')", async () => {
    mockLoad.mockReturnValue(CREDS);
    mockVerify.mockRejectedValue(httpErr(429));
    await expect(requireAuth()).rejects.toThrow(/429/);
  });

  it("#2 a rejected TRANSIA_TOKEN says so (login wouldn't help — it checks the saved login)", async () => {
    mockLoad.mockReturnValue(CREDS);
    process.env.TRANSIA_TOKEN = "revoked-ci";
    mockVerify.mockRejectedValue(new TransiaError(ExitCode.AUTH_ERROR, "Authentication failed.", { status: 401 }));
    await expect(requireAuth()).rejects.toThrow(/TRANSIA_TOKEN/);
  });

  it("#4 verifying a TRANSIA_TOKEN doesn't evict the saved login's confirmation", async () => {
    mockLoad.mockReturnValue(CREDS);
    recordVerification(CREDS.authToken, CREDS.email, ago(4 * DAY));
    process.env.TRANSIA_TOKEN = "ci-tok";
    mockVerify.mockResolvedValueOnce({ valid: true, email: "ci@example.test" });
    await requireAuth();
    delete process.env.TRANSIA_TOKEN;
    mockVerify.mockRejectedValueOnce(offline()); // saved login, offline → still within grace
    await expect(requireAuth()).resolves.toBeUndefined();
  });

  it("#7 a clock that stepped back a few minutes doesn't void a fresh confirmation", async () => {
    mockLoad.mockReturnValue(CREDS);
    recordVerification(CREDS.authToken, CREDS.email, new Date(Date.now() + 2 * 60 * 1000));
    await expect(requireAuth()).resolves.toBeUndefined();
    expect(mockVerify).not.toHaveBeenCalled();
  });
});
