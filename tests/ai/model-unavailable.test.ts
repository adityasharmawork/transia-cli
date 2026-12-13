import { describe, it, expect, vi, afterEach } from "vitest";
import { AnthropicProvider } from "../../src/ai/anthropic";
import { GeminiProvider } from "../../src/ai/gemini";
import { GrokProvider } from "../../src/ai/grok";
import { OpenAIProvider } from "../../src/ai/openai";
import { TransiaError, ExitCode } from "../../src/utils/errors";

const req = { strings: [{ key: "k1", original: "Hello" }], sourceLocale: "en", targetLocale: "es" };
const status = (code: number, body: unknown) =>
  vi.fn(async () => new Response(JSON.stringify(body), { status: code, headers: { "content-type": "application/json" } }));

afterEach(() => vi.unstubAllGlobals());

describe("defaults are models the provider still serves", () => {
  it("Anthropic: Claude Sonnet 4.5 was retired on 2026-11-30 → the current Sonnet", async () => {
    const f = status(200, { content: [{ type: "text", text: '{"k1":"Hola"}' }], stop_reason: "end_turn" });
    vi.stubGlobal("fetch", f);
    await new AnthropicProvider("sk-test").translate(req);
    expect(JSON.parse((f.mock.calls[0] as any)[1].body).model).toBe("claude-sonnet-5-5");
  });
});

describe("a model the provider no longer serves stops the run with the fix, not a raw HTTP error", () => {
  const providers = [
    ["OpenAI", (m?: string) => new OpenAIProvider("sk-test", m)],
    ["Anthropic", (m?: string) => new AnthropicProvider("sk-test", m)],
    ["Gemini", (m?: string) => new GeminiProvider("g-test", m)],
    ["Grok", (m?: string) => new GrokProvider("x-test", m)],
  ] as const;

  for (const [label, make] of providers) {
    it(`${label}: a 404 for the configured model → CONFIG_ERROR naming the model and provider.model`, async () => {
      vi.stubGlobal("fetch", status(404, { error: { message: "The model `old-model-1` does not exist" } }));
      const err = await make("old-model-1").translate(req).catch((e) => e);
      expect(err).toBeInstanceOf(TransiaError);
      expect(err.code).toBe(ExitCode.CONFIG_ERROR);
      expect(err.message).toContain('"old-model-1"');
      expect(err.message).toContain("provider.model");
    });
  }

  it("the default model being gone also says to update Transia", async () => {
    vi.stubGlobal("fetch", status(404, { error: { message: "not found" } }));
    const err = await new GrokProvider("x-test").translate(req).catch((e) => e);
    expect(err.code).toBe(ExitCode.CONFIG_ERROR);
    expect(err.message).toMatch(/update transia/i);
  });

  it("a 400 that names the model as unknown is the same problem", async () => {
    vi.stubGlobal("fetch", status(400, { error: { message: "Model old-model-1 is not supported" } }));
    const err = await new OpenAIProvider("sk-test", "old-model-1").translate(req).catch((e) => e);
    expect(err.code).toBe(ExitCode.CONFIG_ERROR);
  });

  it("other 4xx keep their own meaning (a bad request is not reported as a retired model)", async () => {
    vi.stubGlobal("fetch", status(400, { error: { message: "messages: invalid JSON in request body" } }));
    const err = await new OpenAIProvider("sk-test", "gpt-x").translate(req).catch((e) => e);
    expect(err).toBeInstanceOf(TransiaError);
    expect(err.code).not.toBe(ExitCode.CONFIG_ERROR);
  });

  it("Anthropic's lower-output-cap 400 still retries with the smaller cap (not treated as a retired model)", async () => {
    let n = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        ++n === 1
          ? new Response(JSON.stringify({ error: { message: "max_tokens: 16000 > 4096, which is the maximum allowed for claude-3-haiku-20240307" } }), { status: 400 })
          : new Response(JSON.stringify({ content: [{ type: "text", text: '{"k1":"Hola"}' }], stop_reason: "end_turn" }), { status: 200 })),
    );
    const out = await new AnthropicProvider("sk-test", "claude-3-haiku-20240307").translate(req);
    expect(out.translations.get("k1")).toBe("Hola");
  });
});
