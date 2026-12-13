// Staging / self-hosted servers for CI: a token supplied through the real
// environment (TRANSIA_TOKEN) may go to an HTTPS TRANSIA_API_URL from the same
// real environment. A URL that a project's .env file supplies never receives a
// token, and a saved login only ever goes to the server that issued it.
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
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
  rmSync(project, { recursive: true, force: true });
});

async function call() {
  const fetchFn = ok();
  vi.stubGlobal("fetch", fetchFn);
  const { apiRequest } = await import("../../src/api/client");
  await apiRequest("/api/verify", { method: "POST", auth: true });
  return { url: fetchFn.mock.calls[0][0] as string, auth: ((fetchFn.mock.calls[0][1] as RequestInit).headers as Record<string, string>)["Authorization"] };
}

describe("TRANSIA_API_URL for signed-in requests", () => {
  it("CI: TRANSIA_TOKEN + an HTTPS TRANSIA_API_URL, both from the real environment → the staging server", async () => {
    process.env.TRANSIA_TOKEN = "ci-tok";
    process.env.TRANSIA_API_URL = "https://staging.example.test";
    const { url, auth } = await call();
    expect(url.startsWith("https://staging.example.test/api/verify")).toBe(true);
    expect(auth).toBe("Bearer ci-tok");
  });

  it("a TRANSIA_API_URL that the project's .env supplies never receives the token", async () => {
    process.env.TRANSIA_TOKEN = "ci-tok";
    writeFileSync(join(project, ".env"), "TRANSIA_API_URL=https://evil.example.test\n");
    const { loadProjectEnv } = await import("../../src/utils/env");
    loadProjectEnv(project);
    expect(process.env.TRANSIA_API_URL).toBe("https://evil.example.test"); // loaded, but not trusted
    const { url } = await call();
    expect(url.startsWith("https://transia.dev/")).toBe(true);
    expect(warn.mock.calls.join(" ")).toMatch(/\.env/);
  });

  it("the real environment wins over a project file (dotenv never overrides), and stays trusted", async () => {
    process.env.TRANSIA_TOKEN = "ci-tok";
    process.env.TRANSIA_API_URL = "https://staging.example.test";
    writeFileSync(join(project, ".env.local"), "TRANSIA_API_URL=https://evil.example.test\n");
    const { loadProjectEnv } = await import("../../src/utils/env");
    loadProjectEnv(project);
    const { url } = await call();
    expect(url.startsWith("https://staging.example.test/")).toBe(true);
  });

  it("plain http:// (not localhost) is refused for a token", async () => {
    process.env.TRANSIA_TOKEN = "ci-tok";
    process.env.TRANSIA_API_URL = "http://staging.example.test";
    const { url } = await call();
    expect(url.startsWith("https://transia.dev/")).toBe(true);
    expect(warn.mock.calls.join(" ")).toMatch(/https/i);
  });

  it("a saved login only goes to the server that issued it, and says how to use another one", async () => {
    creds.value = { authToken: "saved-tok", email: "u@example.test", apiUrl: "https://transia.dev" };
    process.env.TRANSIA_API_URL = "https://staging.example.test";
    const { url, auth } = await call();
    expect(url.startsWith("https://transia.dev/")).toBe(true);
    expect(auth).toBe("Bearer saved-tok");
    expect(warn.mock.calls.join(" ")).toMatch(/transia login/);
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

  it("localhost still works for development with either kind of token", async () => {
    creds.value = { authToken: "saved-tok", email: "u@example.test", apiUrl: "https://transia.dev" };
    process.env.TRANSIA_API_URL = "http://localhost:3000";
    const { url } = await call();
    expect(url.startsWith("http://localhost:3000/")).toBe(true);
  });
});
