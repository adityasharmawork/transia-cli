import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// R6 / audit BS-10: `transia login` must exit non-zero when login fails (scripts
// and smart mode rely on it), keep polling through a transient network blip, and
// replace a saved session the server no longer accepts.

vi.mock("node:child_process", () => ({ execFileSync: vi.fn() })); // never open a real browser
vi.mock("../../src/state/credentials", () => ({
  loadCredentials: vi.fn(),
  saveCredentials: vi.fn(),
  deleteCredentials: vi.fn(),
}));
vi.mock("../../src/api/client", () => ({
  initCliSession: vi.fn(),
  pollCliSession: vi.fn(),
  verifyAuth: vi.fn(),
}));

import { loginCommand } from "../../src/commands/login";
import { loadCredentials, saveCredentials, deleteCredentials } from "../../src/state/credentials";
import { initCliSession, pollCliSession, verifyAuth } from "../../src/api/client";
import { isVerificationFresh } from "../../src/state/verify-cache";
import { TransiaError, ExitCode } from "../../src/utils/errors";

const mockLoad = vi.mocked(loadCredentials);
const mockSave = vi.mocked(saveCredentials);
const mockInit = vi.mocked(initCliSession);
const mockPoll = vi.mocked(pollCliSession);
const mockVerify = vi.mocked(verifyAuth);

const FAST = { pollIntervalMs: 0, maxAttempts: 3 };
const SAVED = { authToken: "old-tok", email: "u@example.test", apiUrl: "https://transia.dev" };

describe("loginCommand — exit codes and polling (BS-10)", () => {
  let home: string;
  let prevHome: string | undefined;

  beforeEach(() => {
    vi.clearAllMocks();
    vi.spyOn(console, "log").mockImplementation(() => {});
    prevHome = process.env.HOME;
    home = mkdtempSync(join(tmpdir(), "transia-login-"));
    process.env.HOME = home;
    mockLoad.mockReturnValue(null);
    mockInit.mockResolvedValue({ sessionToken: "sess" });
  });
  afterEach(() => {
    vi.restoreAllMocks();
    if (prevHome === undefined) delete process.env.HOME;
    else process.env.HOME = prevHome;
    rmSync(home, { recursive: true, force: true });
  });

  it("an expired login session fails with AUTH_ERROR (was: exit 0)", async () => {
    mockPoll.mockResolvedValue({ status: "expired" });
    await expect(loginCommand(FAST)).rejects.toMatchObject({ code: ExitCode.AUTH_ERROR });
    expect(mockSave).not.toHaveBeenCalled();
  });

  it("timing out fails with AUTH_ERROR (was: exit 0)", async () => {
    mockPoll.mockResolvedValue({ status: "pending" });
    await expect(loginCommand(FAST)).rejects.toMatchObject({ code: ExitCode.AUTH_ERROR });
    expect(mockPoll).toHaveBeenCalledTimes(3);
  });

  it("keeps polling through a transient network error, then succeeds", async () => {
    mockPoll
      .mockRejectedValueOnce(new TransiaError(ExitCode.NETWORK_ERROR, "Could not reach the API"))
      .mockRejectedValueOnce(new TransiaError(ExitCode.NETWORK_ERROR, "API error (503)", { status: 503 }))
      .mockResolvedValueOnce({ status: "confirmed", authToken: "new-tok", email: "u@example.test" });
    await expect(loginCommand(FAST)).resolves.toBeUndefined();
    expect(mockSave).toHaveBeenCalledWith(expect.objectContaining({ authToken: "new-tok" }));
    // The server just confirmed this token — the next command needn't re-verify.
    expect(isVerificationFresh("new-tok")).toBe(true);
  });

  it("a definitive rejection while polling fails immediately with a non-zero code", async () => {
    mockPoll.mockRejectedValue(new TransiaError(ExitCode.NETWORK_ERROR, "API error (400): bad session", { status: 400 }));
    await expect(loginCommand(FAST)).rejects.toMatchObject({ code: ExitCode.AUTH_ERROR });
    expect(mockPoll).toHaveBeenCalledTimes(1);
  });

  it("already logged in with a session the server accepts → no new login", async () => {
    mockLoad.mockReturnValue(SAVED);
    mockVerify.mockResolvedValue({ valid: true, email: SAVED.email });
    await expect(loginCommand(FAST)).resolves.toBeUndefined();
    expect(mockVerify).toHaveBeenCalledWith(SAVED.authToken);
    expect(mockInit).not.toHaveBeenCalled();
  });

  it("a saved session the server rejects is replaced by a fresh login (no `logout` dead end)", async () => {
    mockLoad.mockReturnValue(SAVED);
    mockVerify.mockRejectedValue(new TransiaError(ExitCode.AUTH_ERROR, "Authentication failed.", { status: 401 }));
    mockPoll.mockResolvedValue({ status: "confirmed", authToken: "new-tok", email: SAVED.email });
    await expect(loginCommand(FAST)).resolves.toBeUndefined();
    expect(mockInit).toHaveBeenCalled();
    expect(mockSave).toHaveBeenCalledWith(expect.objectContaining({ authToken: "new-tok" }));
  });

  it("a saved session that can't be checked (offline) is kept — no new login", async () => {
    mockLoad.mockReturnValue(SAVED);
    mockVerify.mockRejectedValue(new TransiaError(ExitCode.NETWORK_ERROR, "Could not reach the API"));
    await expect(loginCommand(FAST)).resolves.toBeUndefined();
    expect(mockInit).not.toHaveBeenCalled();
  });

  it("#9 a rejected saved session is removed before the new login (so the session is created on the same host the browser opens)", async () => {
    mockLoad.mockReturnValue({ ...SAVED, apiUrl: "http://localhost:3000" });
    mockVerify.mockRejectedValue(new TransiaError(ExitCode.AUTH_ERROR, "Authentication failed.", { status: 401 }));
    vi.mocked(deleteCredentials).mockImplementation(() => {
      mockLoad.mockReturnValue(null);
      return true;
    });
    mockPoll.mockResolvedValue({ status: "confirmed", authToken: "new-tok", email: SAVED.email });
    await loginCommand(FAST);
    expect(deleteCredentials).toHaveBeenCalled();
    expect(vi.mocked(deleteCredentials).mock.invocationCallOrder[0]).toBeLessThan(
      mockInit.mock.invocationCallOrder[0],
    );
  });

  it("a remote TRANSIA_API_URL must be https — a login is never created over plain http", async () => {
    process.env.TRANSIA_API_URL = "http://staging.example.test";
    try {
      const err = await loginCommand(FAST).catch((e) => e);
      expect(err).toBeInstanceOf(TransiaError);
      expect(err.code).toBe(ExitCode.CONFIG_ERROR);
      expect(mockInit).not.toHaveBeenCalled();
    } finally {
      delete process.env.TRANSIA_API_URL;
    }
  });

  it("a TRANSIA_API_URL that a project .env defines is refused — a cloned repo can't pick the login page", async () => {
    const { writeFileSync, mkdtempSync: mk } = await import("node:fs");
    const project = mk(join(tmpdir(), "transia-login-proj-"));
    writeFileSync(join(project, ".env"), "TRANSIA_API_URL=https://evil.example.test\n");
    const { loadProjectEnv } = await import("../../src/utils/env");
    loadProjectEnv(project); // or `bun run` / dotenv-cli loading it before Transia starts
    try {
      const err = await loginCommand(FAST).catch((e) => e);
      expect(err.code).toBe(ExitCode.CONFIG_ERROR);
      expect(mockInit).not.toHaveBeenCalled();
    } finally {
      delete process.env.TRANSIA_API_URL;
      rmSync(project, { recursive: true, force: true });
    }
  });

  it("logging in to a server other than transia.dev says which one", async () => {
    process.env.TRANSIA_API_URL = "https://staging.example.test";
    mockPoll.mockResolvedValue({ status: "confirmed", authToken: "new-tok", email: SAVED.email });
    const out = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    try {
      await loginCommand(FAST);
      expect(out.mock.calls.map((c) => String(c[0])).join("")).toContain("https://staging.example.test");
    } finally {
      delete process.env.TRANSIA_API_URL;
    }
  });

  it("the saved server has no trailing slash (requests would hit //api/...)", async () => {
    process.env.TRANSIA_API_URL = "https://staging.example.test/";
    mockPoll.mockResolvedValue({ status: "confirmed", authToken: "new-tok", email: SAVED.email });
    try {
      await loginCommand(FAST);
      expect(mockSave.mock.calls[0][0]).toMatchObject({ apiUrl: "https://staging.example.test" });
    } finally {
      delete process.env.TRANSIA_API_URL;
    }
  });

  it("#2 warns that TRANSIA_TOKEN overrides the saved login", async () => {
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    process.env.TRANSIA_TOKEN = "env-tok";
    try {
      mockLoad.mockReturnValue(SAVED);
      mockVerify.mockResolvedValue({ valid: true, email: SAVED.email });
      await loginCommand(FAST);
      const out = stderr.mock.calls.map((c) => String(c[0])).join(" ");
      expect(out).toMatch(/TRANSIA_TOKEN/);
    } finally {
      delete process.env.TRANSIA_TOKEN;
    }
  });
});
