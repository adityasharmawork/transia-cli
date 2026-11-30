import { describe, it, expect } from "vitest";
import { translateLocale, type EngineEntry } from "../../src/translate/engine";
import { ResponseFormatError, type AIProvider, type TranslationRequest } from "../../src/ai/provider";
import { TransiaError, ExitCode } from "../../src/utils/errors";

// R8 / audit BT-2, BT-7: no translation is ever dropped silently. Short keys
// (k1…kN) are sent instead of 64-hex hashes; a key the model drops is retried
// once on its own; a malformed / truncated response splits the batch instead of
// failing it; every outcome is counted per locale.

const entries = (n: number): EngineEntry[] =>
  Array.from({ length: n }, (_, i) => ({ hash: `h${i}`.padEnd(64, "0"), original: `Hello ${i}`, context: null, source: `a.tsx:${i}` }));

function fakeProvider(respond: (req: TranslationRequest, call: number) => Record<string, string> | Error): AIProvider & { calls: TranslationRequest[] } {
  const calls: TranslationRequest[] = [];
  return {
    name: "fake",
    calls,
    destroy() {},
    async translate(req) {
      calls.push(req);
      const r = respond(req, calls.length);
      if (r instanceof Error) throw r;
      return { translations: new Map(Object.entries(r)), provider: "fake", model: "m", tokensUsed: 10 };
    },
  };
}
const echo = (req: TranslationRequest) => Object.fromEntries(req.strings.map((s) => [s.key, `ES ${s.original}`]));
const base = { sourceLocale: "en", targetLocale: "es" };
const ok = () => ({ valid: true, errors: [] as string[], warnings: [] as string[] });

describe("translateLocale", () => {
  it("sends short keys, not 64-hex hashes, and maps results back", async () => {
    const p = fakeProvider(echo);
    const out = await translateLocale(p, entries(3), base, { validate: ok });
    expect(p.calls[0].strings.map((s) => s.key)).toEqual(["k1", "k2", "k3"]);
    expect(out.translated.map((t) => [t.hash.slice(0, 2), t.value])).toEqual([
      ["h0", "ES Hello 0"],
      ["h1", "ES Hello 1"],
      ["h2", "ES Hello 2"],
    ]);
    expect(out.tokens).toBe(10);
  });

  it("BT-2: a key the model drops is retried once on its own, then reported (never silent)", async () => {
    const recovered = fakeProvider((req, call) => {
      const r = echo(req);
      if (call === 1) delete r.k2;
      return r;
    });
    const a = await translateLocale(recovered, entries(3), base, { validate: ok });
    expect(a.translated).toHaveLength(3);
    expect(recovered.calls[1].strings.map((s) => s.original)).toEqual(["Hello 1"]);

    const stubborn = fakeProvider((req) => {
      const r = echo(req);
      for (const s of req.strings) if (s.original === "Hello 1") delete r[s.key];
      return r;
    });
    const b = await translateLocale(stubborn, entries(3), base, { validate: ok });
    expect(b.translated).toHaveLength(2);
    expect(b.dropped).toEqual(["a.tsx:1"]);
  });

  it("BT-7: a malformed / truncated response splits the batch instead of failing it", async () => {
    const p = fakeProvider((req) => (req.strings.length > 2 ? new ResponseFormatError("truncated") : echo(req)));
    const out = await translateLocale(p, entries(8), base, { validate: ok });
    expect(out.translated).toHaveLength(8);
    expect(out.failed).toBe(0);
  });

  it("a transport failure fails the batch's strings (no split), with the reason", async () => {
    const p = fakeProvider(() => new TransiaError(ExitCode.NETWORK_ERROR, "All 4 attempts failed: HTTP 503"));
    const out = await translateLocale(p, entries(4), base, { validate: ok, batchSize: 2 });
    expect(out.failed).toBe(4);
    expect(out.translated).toHaveLength(0);
    expect(out.errors[0]).toMatch(/503/);
    expect(p.calls).toHaveLength(2);
  });

  it("an auth error stops everything", async () => {
    const p = fakeProvider(() => new TransiaError(ExitCode.AUTH_ERROR, "bad key"));
    await expect(translateLocale(p, entries(2), base, { validate: ok })).rejects.toMatchObject({ code: ExitCode.AUTH_ERROR });
  });

  it("validation rejections are counted with their source", async () => {
    const p = fakeProvider(echo);
    const out = await translateLocale(p, entries(2), base, {
      validate: (e) => (e.original === "Hello 1" ? { valid: false, errors: ["missing {name}"], warnings: [] } : ok()),
    });
    expect(out.translated).toHaveLength(1);
    expect(out.rejected).toEqual([{ source: "a.tsx:1", reason: "missing {name}" }]);
  });
});

describe("R8a review — engine", () => {
  it("#3 tokens spent on a malformed reply are counted", async () => {
    const p = fakeProvider((req) => {
      if (req.strings.length > 1) {
        const e = new ResponseFormatError("truncated");
        (e as any).tokensUsed = 500;
        return e;
      }
      return echo(req);
    });
    const out = await translateLocale(p, entries(2), base, { validate: ok });
    expect(out.tokens).toBe(500 + 10 + 10);
  });
  it("#7 a model that always answers in prose doesn't explode into dozens of requests", async () => {
    const p = fakeProvider(() => new ResponseFormatError("no JSON"));
    const out = await translateLocale(p, entries(50), base, { validate: ok });
    expect(out.failed).toBe(50);
    expect(p.calls.length).toBeLessThanOrEqual(15);
  });
});

describe("R9 review — engine", () => {
  it("a config error (rejected project key) stops the run instead of failing every batch", async () => {
    const p = fakeProvider(() => new TransiaError(ExitCode.CONFIG_ERROR, "Transia rejected this project's API key"));
    await expect(translateLocale(p, entries(120), base, { validate: ok })).rejects.toMatchObject({ code: ExitCode.CONFIG_ERROR });
    expect(p.calls.length).toBeLessThanOrEqual(3); // at most the concurrent first wave
  });
});
