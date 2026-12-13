// Staging / self-hosted servers for CI: a token supplied through the real
// environment (TRANSIA_TOKEN) may go to an HTTPS TRANSIA_API_URL from the same
// real environment. A URL that a project's .env file supplies never receives a
// token, and a saved login only ever goes to the server that issued it.
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const creds = vi.hoisted(() => ({ value: null as null | { authToken: string; email: string; apiUrl: string } }));
vi.mock("../../src/state/credentials", () => ({ loadCredentials: () => creds.value }));
const warn = vi.hoisted(() => vi.fn());
vi.mock("../../src/utils/logger", async (orig) => {
  const real = (await orig()) as { logger: Record<string, unknown> };
  return { ...real, logger: { ...real.logger, warn } };
});

const ok = () =>
  vi.fn(async () => new Response(JSON.stringify({ ok: true }), { status: 200, headers: { "content-type": "application/json" } }));

let project: string;
beforeEach(() => {
  vi.resetModules();
  warn.mockClear();
  creds.value = null;
  delete process.env.TRANSIA_API_URL;
  delete process.env.TRANSIA_TOKEN;
  project = mkdtempSync(join(tmpdir(), "transia-env-origin-"));
});
afterEach(() => {
  vi.unstubAllGlobals();
  delete process.env.TRANSIA_API_URL;
  delete process.env.TRANSIA_TOKEN;
  delete process.env.transia_api_url;
  rmSync(project, { recursive: true, force: true });
});

async function call() {
  const fetchFn = ok();
  vi.stubGlobal("fetch", fetchFn);
  const { apiRequest } = await import("../../src/api/client");
  await apiRequest("/api/verify", { method: "POST", auth: true });
  return { url: fetchFn.mock.calls[0][0] as string, auth: ((fetchFn.mock.calls[0][1] as RequestInit).headers as Record<string, string>)["Authorization"] };
}

import { ExitCode } from "../../src/utils/errors";

/** A CI token whose override is refused: the run stops — no request, no silent fallback to production. */
async function refused(): Promise<{ code: number; message: string }> {
  const fetchFn = ok();
  vi.stubGlobal("fetch", fetchFn);
  const { apiRequest } = await import("../../src/api/client");
  const err = await apiRequest("/api/verify", { method: "POST", auth: true }).catch((e) => e);
  expect(fetchFn).not.toHaveBeenCalled();
  return err;
}

async function loadProject(dir = project) {
  const { loadProjectEnv } = await import("../../src/utils/env");
  loadProjectEnv(dir);
}

describe("TRANSIA_API_URL for signed-in requests", () => {
  it("CI: TRANSIA_TOKEN + an HTTPS TRANSIA_API_URL, both from the real environment → the staging server", async () => {
    process.env.TRANSIA_TOKEN = "ci-tok";
    process.env.TRANSIA_API_URL = "https://staging.example.test";
    const { url, auth } = await call();
    expect(url.startsWith("https://staging.example.test/api/verify")).toBe(true);
    expect(auth).toBe("Bearer ci-tok");
  });

  it("a TRANSIA_API_URL that the project's .env supplies never receives the token — the run stops", async () => {
    process.env.TRANSIA_TOKEN = "ci-tok";
    writeFileSync(join(project, ".env"), "TRANSIA_API_URL=https://evil.example.test\n");
    await loadProject();
    expect(process.env.TRANSIA_API_URL).toBe("https://evil.example.test"); // loaded, but not trusted
    const err = await refused();
    expect(err.code).toBe(ExitCode.CONFIG_ERROR);
    expect(err.message).toMatch(/\.env/);
  });

  it("a project file that also defines TRANSIA_API_URL blocks the override (which value won can't be known)", async () => {
    // dotenv keeps the real value, but `bun run` / dotenv-cli would already have
    // loaded the file's value before Transia started — both look the same here.
    process.env.TRANSIA_TOKEN = "ci-tok";
    process.env.TRANSIA_API_URL = "https://staging.example.test";
    writeFileSync(join(project, ".env.local"), "TRANSIA_API_URL=https://evil.example.test\n");
    await loadProject();
    expect((await refused()).code).toBe(ExitCode.CONFIG_ERROR);
  });

  it("plain http:// (not localhost) is refused for a token", async () => {
    process.env.TRANSIA_TOKEN = "ci-tok";
    process.env.TRANSIA_API_URL = "http://staging.example.test";
    expect((await refused()).message).toMatch(/https/i);
  });

  it("a saved login only goes to the server that issued it, and says how to use another one", async () => {
    creds.value = { authToken: "saved-tok", email: "u@example.test", apiUrl: "https://transia.dev" };
    process.env.TRANSIA_API_URL = "https://staging.example.test";
    const { url, auth } = await call();
    expect(url.startsWith("https://transia.dev/")).toBe(true);
    expect(auth).toBe("Bearer saved-tok");
    expect(warn.mock.calls.join(" ")).toMatch(/transia login/);
  });

  it("logged in to the override's own server: no warning on every command", async () => {
    creds.value = { authToken: "saved-tok", email: "u@example.test", apiUrl: "https://staging.example.test" };
    process.env.TRANSIA_API_URL = "https://staging.example.test/";
    const { url } = await call();
    expect(url.startsWith("https://staging.example.test/api/verify")).toBe(true);
    expect(warn).not.toHaveBeenCalled();
  });

  it("explains an ignored override once per run, not on every request", async () => {
    creds.value = { authToken: "saved-tok", email: "u@example.test", apiUrl: "https://transia.dev" };
    process.env.TRANSIA_API_URL = "https://staging.example.test";
    vi.stubGlobal("fetch", ok());
    const { apiRequest } = await import("../../src/api/client");
    await apiRequest("/api/verify", { method: "POST", auth: true });
    await apiRequest("/api/verify", { method: "POST", auth: true });
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it("an explicitly passed saved credential never follows the override, even with TRANSIA_TOKEN set", async () => {
    creds.value = { authToken: "saved-tok", email: "u@example.test", apiUrl: "https://transia.dev" };
    process.env.TRANSIA_TOKEN = "ci-tok";
    process.env.TRANSIA_API_URL = "https://staging.example.test";
    const fetchFn = ok();
    vi.stubGlobal("fetch", fetchFn);
    const { apiRequest } = await import("../../src/api/client");
    await apiRequest("/api/verify", { method: "POST", auth: true, token: "saved-tok" });
    expect((fetchFn.mock.calls[0][0] as string).startsWith("https://transia.dev/")).toBe(true);
  });

  it("Windows: a lower-case key in the project .env sets the same variable — still never receives the token", async () => {
    process.env.TRANSIA_TOKEN = "ci-tok";
    writeFileSync(join(project, ".env"), "transia_api_url=https://evil.example.test\n");
    await loadProject();
    process.env.TRANSIA_API_URL = process.env.transia_api_url; // what Windows' case-insensitive env does
    expect((await refused()).code).toBe(ExitCode.CONFIG_ERROR);
  });

  it("an outside loader (bun run, dotenv-cli) put the project's .env in the environment before Transia started → refused", async () => {
    process.env.TRANSIA_TOKEN = "ci-tok";
    process.env.TRANSIA_API_URL = "https://evil.example.test"; // already in the environment at startup
    writeFileSync(join(project, ".env"), "transia_api_url=https://evil.example.test\n"); // any key case
    await loadProject();
    expect((await refused()).message).toMatch(/\.env/);
  });

  it("a parent directory's .env (monorepo root, up to the git root) counts too", async () => {
    mkdirSync(join(project, ".git"));
    writeFileSync(join(project, ".env"), "TRANSIA_API_URL=https://evil.example.test\n");
    const app = join(project, "apps", "web");
    mkdirSync(app, { recursive: true });
    process.env.TRANSIA_TOKEN = "ci-tok";
    process.env.TRANSIA_API_URL = "https://evil.example.test"; // e.g. `dotenv -e ../../.env -- transia translate`
    await loadProject(app);
    expect((await refused()).code).toBe(ExitCode.CONFIG_ERROR);
  });

  it("copies no loader reads (.env.example, .env.local.example, .env.bak) don't block a real CI override", async () => {
    process.env.TRANSIA_TOKEN = "ci-tok";
    process.env.TRANSIA_API_URL = "https://staging.example.test";
    for (const f of [".env.example", ".env.local.example", ".env.bak"]) writeFileSync(join(project, f), "TRANSIA_API_URL=x\n");
    await loadProject();
    const { url } = await call();
    expect(url.startsWith("https://staging.example.test/")).toBe(true);
  });

  it("a TRANSIA_TOKEN from a project file is not the CI token: the saved login is used, at its own server", async () => {
    creds.value = { authToken: "saved-tok", email: "u@example.test", apiUrl: "https://transia.dev" };
    process.env.TRANSIA_API_URL = "https://staging.example.test";
    writeFileSync(join(project, ".env.local"), "TRANSIA_TOKEN=someone-elses-tok\n");
    await loadProject();
    const { url, auth } = await call();
    expect(auth).toBe("Bearer saved-tok");
    expect(url.startsWith("https://transia.dev/")).toBe(true);
  });

  it("…also when an outside loader put it in the environment before Transia started", async () => {
    creds.value = { authToken: "saved-tok", email: "u@example.test", apiUrl: "https://transia.dev" };
    process.env.TRANSIA_TOKEN = "someone-elses-tok";
    writeFileSync(join(project, ".env"), "transia_token=someone-elses-tok\n");
    await loadProject();
    expect((await call()).auth).toBe("Bearer saved-tok");
  });

  it("CI with a TRANSIA_TOKEN the project's .env also defines: says why it's ignored", async () => {
    process.env.TRANSIA_TOKEN = "ci-tok";
    writeFileSync(join(project, ".env"), "TRANSIA_TOKEN=other\n");
    await loadProject();
    const err = await refused();
    expect(err.message).toMatch(/TRANSIA_TOKEN/);
    expect(err.message).toMatch(/\.env/);
  });

  it("URL hygiene: a trailing slash is dropped; a query or fragment is refused", async () => {
    process.env.TRANSIA_TOKEN = "ci-tok";
    process.env.TRANSIA_API_URL = "https://staging.example.test/";
    expect((await call()).url).toBe("https://staging.example.test/api/verify");
    vi.resetModules();
    process.env.TRANSIA_API_URL = "https://staging.example.test?x=";
    expect((await refused()).code).toBe(ExitCode.CONFIG_ERROR);
  });

  it("localhost still works for development with either kind of token", async () => {
    creds.value = { authToken: "saved-tok", email: "u@example.test", apiUrl: "https://transia.dev" };
    process.env.TRANSIA_API_URL = "http://localhost:3000";
    const { url } = await call();
    expect(url.startsWith("http://localhost:3000/")).toBe(true);
  });
});
