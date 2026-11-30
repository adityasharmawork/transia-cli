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
