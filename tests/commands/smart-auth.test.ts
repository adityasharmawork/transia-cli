import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// R6 / audit BS-1: bare `transia` (smart mode) is the main entry point — it must
// pass the same account gate as every other command, not just check that a
// credentials file exists.

vi.mock("../../src/state/credentials", () => ({ loadCredentials: vi.fn() }));
vi.mock("../../src/api/client", () => ({ verifyAuth: vi.fn(), createProject: vi.fn() }));
vi.mock("../../src/commands/init", () => ({ initCommand: vi.fn() }));
vi.mock("../../src/commands/translate", () => ({ translateCommand: vi.fn() }));
vi.mock("../../src/commands/login", () => ({ loginCommand: vi.fn() }));

import { smartCommand } from "../../src/commands/smart";
import { loadCredentials } from "../../src/state/credentials";
import { verifyAuth } from "../../src/api/client";
import { initCommand } from "../../src/commands/init";
import { loginCommand } from "../../src/commands/login";
import { TransiaError, ExitCode } from "../../src/utils/errors";

const mockLoad = vi.mocked(loadCredentials);
const mockVerify = vi.mocked(verifyAuth);
const CREDS = { authToken: "tok", email: "u@example.test", apiUrl: "https://transia.dev" };

describe("smartCommand — account gate (BS-1)", () => {
  let home: string;
  let project: string;
  let prevHome: string | undefined;

  beforeEach(() => {
    vi.clearAllMocks();
    vi.spyOn(console, "log").mockImplementation(() => {});
    prevHome = process.env.HOME;
    home = mkdtempSync(join(tmpdir(), "transia-smart-home-"));
    project = mkdtempSync(join(tmpdir(), "transia-smart-proj-"));
    process.env.HOME = home;
    delete process.env.TRANSIA_TOKEN;
  });
  afterEach(() => {
    vi.restoreAllMocks();
    delete process.env.TRANSIA_TOKEN;
    if (prevHome === undefined) delete process.env.HOME;
    else process.env.HOME = prevHome;
    rmSync(home, { recursive: true, force: true });
    rmSync(project, { recursive: true, force: true });
  });

  it("a revoked session stops smart mode before it initializes anything", async () => {
    mockLoad.mockReturnValue(CREDS);
    mockVerify.mockRejectedValue(new TransiaError(ExitCode.AUTH_ERROR, "Authentication failed.", { status: 401 }));
    await expect(smartCommand(project, { yes: true })).rejects.toMatchObject({ code: ExitCode.AUTH_ERROR });
    expect(initCommand).not.toHaveBeenCalled();
  });

  it("a verified session proceeds", async () => {
    mockLoad.mockReturnValue(CREDS);
    mockVerify.mockResolvedValue({ valid: true, email: CREDS.email });
    await smartCommand(project, { yes: true });
    expect(mockVerify).toHaveBeenCalledTimes(1);
    expect(initCommand).toHaveBeenCalled();
  });

  it("TRANSIA_TOKEN counts as a login in smart mode (CI) — and is verified", async () => {
    mockLoad.mockReturnValue(null);
    process.env.TRANSIA_TOKEN = "ci-tok";
    mockVerify.mockResolvedValue({ valid: true, email: "ci@example.test" });
    await smartCommand(project, { yes: true });
    expect(mockVerify).toHaveBeenCalledTimes(1);
    expect(initCommand).toHaveBeenCalled();
  });

  it("a failed login in smart mode fails the command (non-zero), it doesn't carry on", async () => {
    mockLoad.mockReturnValue(null);
    vi.mocked(loginCommand).mockRejectedValue(new TransiaError(ExitCode.AUTH_ERROR, "Login timed out."));
    const prevTTY = process.stdin.isTTY;
    Object.defineProperty(process.stdin, "isTTY", { value: true, configurable: true });
    try {
      await expect(smartCommand(project, { yes: true })).rejects.toMatchObject({ code: ExitCode.AUTH_ERROR });
      expect(initCommand).not.toHaveBeenCalled();
    } finally {
      Object.defineProperty(process.stdin, "isTTY", { value: prevTTY, configurable: true });
    }
  });
});
