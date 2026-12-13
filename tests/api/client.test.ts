import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

vi.mock("../../src/state/credentials", () => ({
  loadCredentials: () => ({
    authToken: "secret-token",
    email: "u@example.com",
    apiUrl: "https://transia.dev",
  }),
}));

import { apiRequest } from "../../src/api/client";

function mockFetch() {
  const fn = vi.fn(async () =>
    new Response(JSON.stringify({ ok: true }), {
      status: 200,
      headers: { "content-type": "application/json" },
    }),
  );
  vi.stubGlobal("fetch", fn);
  return fn;
}

describe("apiRequest — origin pinning, redirects, timeout", () => {
  beforeEach(() => {
    delete process.env.TRANSIA_API_URL;
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    delete process.env.TRANSIA_API_URL;
    delete process.env.TRANSIA_TOKEN;
  });

  it("uses TRANSIA_TOKEN as the bearer when set (CI auth)", async () => {
    process.env.TRANSIA_TOKEN = "ci-tok";
    const fetchFn = mockFetch();
    await apiRequest("/api/verify", { method: "POST", auth: true });
    const opts = fetchFn.mock.calls[0][1] as RequestInit;
    expect((opts.headers as Record<string, string>)["Authorization"]).toBe("Bearer ci-tok");
  });

  it("ignores a non-localhost TRANSIA_API_URL for an authenticated request", async () => {
    process.env.TRANSIA_API_URL = "https://evil.example";
    const fetchFn = mockFetch();
    await apiRequest("/api/verify", { method: "POST", auth: true });
    const calledUrl = fetchFn.mock.calls[0][0] as string;
    expect(calledUrl.startsWith("https://transia.dev")).toBe(true);
    expect(calledUrl).not.toContain("evil.example");
  });

  it("honors a localhost TRANSIA_API_URL for dev", async () => {
    process.env.TRANSIA_API_URL = "http://localhost:3000";
    const fetchFn = mockFetch();
    await apiRequest("/api/verify", { method: "POST", auth: true });
    const calledUrl = fetchFn.mock.calls[0][0] as string;
    expect(calledUrl.startsWith("http://localhost:3000")).toBe(true);
  });

  it("ignores a hostname that merely contains 'localhost' as a substring (no bypass)", async () => {
    process.env.TRANSIA_API_URL = "https://localhost.evil.com";
    const fetchFn = mockFetch();
    await apiRequest("/api/verify", { method: "POST", auth: true });
    const calledUrl = fetchFn.mock.calls[0][0] as string;
    expect(calledUrl.startsWith("https://transia.dev")).toBe(true);
    expect(calledUrl).not.toContain("evil.com");
  });

  it("ignores 'localhost' appearing only in the path (no bypass)", async () => {
    process.env.TRANSIA_API_URL = "https://evil.com/localhost";
    const fetchFn = mockFetch();
    await apiRequest("/api/verify", { method: "POST", auth: true });
    const calledUrl = fetchFn.mock.calls[0][0] as string;
    expect(calledUrl.startsWith("https://transia.dev")).toBe(true);
    expect(calledUrl).not.toContain("evil.com");
  });

  it("refuses redirects and sets a timeout signal on fetch", async () => {
    const fetchFn = mockFetch();
    await apiRequest("/api/verify", { method: "POST", auth: true });
    const opts = fetchFn.mock.calls[0][1] as RequestInit;
    expect(opts.redirect).toBe("error");
    expect(opts.signal).toBeInstanceOf(AbortSignal);
  });
});

describe("R6 — verify + 401 handling", () => {
  let home: string;
  let prevHome: string | undefined;
  beforeEach(async () => {
    const { mkdtempSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    prevHome = process.env.HOME;
    home = mkdtempSync(join(tmpdir(), "transia-client-r6-"));
    process.env.HOME = home;
    delete process.env.TRANSIA_API_URL;
    delete process.env.TRANSIA_TOKEN;
  });
  afterEach(async () => {
    const { rmSync } = await import("node:fs");
    vi.unstubAllGlobals();
    if (prevHome === undefined) delete process.env.HOME;
    else process.env.HOME = prevHome;
    rmSync(home, { recursive: true, force: true });
  });

  it("any 401 drops the cached verification, so the next command re-checks", async () => {
    const { recordVerification, readVerifyCache } = await import("../../src/state/verify-cache");
    recordVerification("secret-token", "u@example.com");
    vi.stubGlobal("fetch", vi.fn(async () => new Response("{}", { status: 401 })));
    await expect(apiRequest("/api/translate", { method: "POST" })).rejects.toMatchObject({ code: 2 });
    expect(readVerifyCache()).toBeNull();
  });

  it("verifyAuth can check a specific token (login re-checking the saved one), even with TRANSIA_TOKEN set", async () => {
    const { verifyAuth } = await import("../../src/api/client");
    process.env.TRANSIA_TOKEN = "env-tok";
    const fetchFn = mockFetch();
    await verifyAuth("saved-tok");
    const headers = (fetchFn.mock.calls[0][1] as RequestInit).headers as Record<string, string>;
    expect(headers.Authorization).toBe("Bearer saved-tok");
  });

  it("verifyAuth uses a short timeout (an offline `status` must not hang for minutes)", async () => {
    const { verifyAuth } = await import("../../src/api/client");
    const spy = vi.spyOn(AbortSignal, "timeout");
    mockFetch();
    await verifyAuth();
    expect(spy).toHaveBeenCalledWith(expect.any(Number));
    expect(spy.mock.calls[0][0]).toBeLessThanOrEqual(20_000);
    spy.mockRestore();
  });
});

describe("R9 / C3-7 — a rejected PROJECT key isn't a logout", () => {
  let home: string;
  let prevHome: string | undefined;
  beforeEach(async () => {
    const { mkdtempSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    prevHome = process.env.HOME;
    home = mkdtempSync(join(tmpdir(), "transia-client-r9-"));
    process.env.HOME = home;
  });
  afterEach(async () => {
    const { rmSync } = await import("node:fs");
    vi.unstubAllGlobals();
    if (prevHome === undefined) delete process.env.HOME;
    else process.env.HOME = prevHome;
    rmSync(home, { recursive: true, force: true });
  });

  it("401 'Invalid API key' → a project-key error; the session's verification is kept", async () => {
    const { recordVerification, readVerifyCache } = await import("../../src/state/verify-cache");
    recordVerification("secret-token", "u@example.com");
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ error: "Invalid API key" }), { status: 401 })));
    const err = await apiRequest("/api/translate", { method: "POST" }).catch((e) => e);
    expect(err.code).toBe(3); // CONFIG_ERROR
    expect(err.message).toMatch(/TRANSIA_PROJECT_API_KEY/);
    expect(readVerifyCache()).not.toBeNull();
  });
});

describe("the server's machine-readable `code` wins over message matching (web contract)", () => {
  let home: string;
  let prevHome: string | undefined;
  beforeEach(async () => {
    const { mkdtempSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    prevHome = process.env.HOME;
    home = mkdtempSync(join(tmpdir(), "transia-client-code-"));
    process.env.HOME = home;
  });
  afterEach(async () => {
    const { rmSync } = await import("node:fs");
    vi.unstubAllGlobals();
    if (prevHome === undefined) delete process.env.HOME;
    else process.env.HOME = prevHome;
    rmSync(home, { recursive: true, force: true });
  });
  const reply = (status: number, body: Record<string, unknown>) =>
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify(body), { status })));

  it("code project_key_invalid → project-key error, session kept — whatever the message says", async () => {
    const { recordVerification, readVerifyCache } = await import("../../src/state/verify-cache");
    recordVerification("secret-token", "u@example.com");
    reply(401, { error: "Nope", code: "project_key_invalid" });
    const err = await apiRequest("/api/translate", { method: "POST" }).catch((e) => e);
    expect(err.code).toBe(3);
    expect(readVerifyCache()).not.toBeNull();
  });

  it("code session_invalid → logged out, even if the message mentions an API key", async () => {
    const { recordVerification, readVerifyCache } = await import("../../src/state/verify-cache");
    recordVerification("secret-token", "u@example.com");
    reply(401, { error: "Your API key session expired", code: "session_invalid" });
    const err = await apiRequest("/api/translate", { method: "POST" }).catch((e) => e);
    expect(err.code).toBe(2); // AUTH_ERROR
    expect(readVerifyCache()).toBeNull();
  });

  it("other errors carry the code for callers (409 project_name_taken)", async () => {
    reply(409, { error: "A project with this name already exists", code: "project_name_taken" });
    const err = await apiRequest("/api/cli/projects", { method: "POST" }).catch((e) => e);
    expect(err.details).toEqual({ status: 409, code: "project_name_taken" });
  });
});

describe("managed provider forwards the catalog format (web contract)", () => {
  afterEach(() => vi.unstubAllGlobals());
  it("sends format so the server applies the right ICU/i18next rules", async () => {
    const { mkdtempSync, writeFileSync, rmSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const dir = mkdtempSync(join(tmpdir(), "transia-managed-"));
    writeFileSync(
      join(dir, "transia.config.json"),
      JSON.stringify({ version: 2, sourceLocale: "en", targetLocales: ["es"], provider: { name: "managed" }, include: ["src/**/*.tsx"], output: { format: "i18next", path: "locales" } }),
    );
    process.env.TRANSIA_PROJECT_API_KEY = ["trn", "live", "testvalue"].join("_");
    const sent: any[] = [];
    vi.stubGlobal("fetch", vi.fn(async (_u: string, init: any) => (sent.push(JSON.parse(init.body)), new Response(JSON.stringify({ translations: { k1: "Hola" } })))));
    try {
      const { ManagedProvider } = await import("../../src/ai/managed");
      await new ManagedProvider(dir).translate({ strings: [{ key: "k1", original: "Hello" }], sourceLocale: "en", targetLocale: "es", format: "i18next" });
      expect(sent[0].format).toBe("i18next");
    } finally {
      delete process.env.TRANSIA_PROJECT_API_KEY;
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("follow-ups review — codes the CLI doesn't know, and codes that must stop a run", () => {
  let home: string;
  let prevHome: string | undefined;
  beforeEach(async () => {
    const { mkdtempSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    prevHome = process.env.HOME;
    home = mkdtempSync(join(tmpdir(), "transia-client-codes2-"));
    process.env.HOME = home;
  });
  afterEach(async () => {
    const { rmSync } = await import("node:fs");
    vi.unstubAllGlobals();
    if (prevHome === undefined) delete process.env.HOME;
    else process.env.HOME = prevHome;
    rmSync(home, { recursive: true, force: true });
  });
  const reply = (status: number, body: Record<string, unknown>) =>
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify(body), { status })));

  it("an unknown 401 code falls back to the message (a future project_key_revoked isn't a logout)", async () => {
    const { recordVerification, readVerifyCache } = await import("../../src/state/verify-cache");
    recordVerification("secret-token", "u@example.com");
    reply(401, { error: "Invalid project API key (revoked)", code: "project_key_revoked" });
    const err = await apiRequest("/api/translate", { method: "POST" }).catch((e) => e);
    expect(err.code).toBe(3);
    expect(readVerifyCache()).not.toBeNull();
  });

  it("plan / access / quota refusals stop the run (CONFIG_ERROR), they aren't per-batch network errors", async () => {
    for (const code of ["project_forbidden", "public_key", "plan_required", "monthly_limit"]) {
      reply(code === "monthly_limit" ? 429 : 403, { error: `refused: ${code}`, code });
      const err = await apiRequest("/api/translate", { method: "POST" }).catch((e) => e);
      expect(err.code, code).toBe(3);
      expect(err.details?.code).toBe(code);
    }
  });
});
