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

  // Founder decision 2026-12-13: the model's own default (adaptive thinking,
  // effort "high") — better quality, more output tokens and time per batch.
  it("the default uses the model's own thinking defaults (no effort / thinking fields)", async () => {
    const f = status(200, { content: [{ type: "text", text: '{"k1":"Hola"}' }], stop_reason: "end_turn" });
    vi.stubGlobal("fetch", f);
    await new AnthropicProvider("sk-test").translate(req);
    const body = JSON.parse((f.mock.calls[0] as any)[1].body);
    expect(body.output_config).toBeUndefined();
    expect(body.thinking).toBeUndefined();
    expect(body.temperature).toBeUndefined();
  });

  it("a batch that thinks for longer than 2 minutes isn't aborted (thinking + reply, non-streamed)", async () => {
    vi.useFakeTimers();
    try {
      let signal: AbortSignal | undefined;
      let answer: ((r: Response) => void) | undefined;
      vi.stubGlobal("fetch", vi.fn((_u: string, init: any) => {
        signal = init.signal;
        return new Promise<Response>((resolve) => { answer = resolve; });
      }));
      const pending = new AnthropicProvider("sk-test").translate(req);
      await vi.advanceTimersByTimeAsync(180_000);
      expect(signal?.aborted).toBe(false);
      answer!(new Response(JSON.stringify({ content: [{ type: "text", text: '{"k1":"Hola"}' }], stop_reason: "end_turn" }), { status: 200 }));
      expect((await pending).translations.get("k1")).toBe("Hola");
    } finally {
      vi.useRealTimers();
    }
  });

  it("Grok: grok-2 is retired → grok-4.3 (founder decision 2026-12-13)", async () => {
    const f = status(200, { choices: [{ message: { content: '{"k1":"Hola"}' } }] });
    vi.stubGlobal("fetch", f);
    await new GrokProvider("x-test").translate(req);
    expect(JSON.parse((f.mock.calls[0] as any)[1].body).model).toBe("grok-4.3");
  });

  it("a model the user chose gets no effort field (older models reject it with a 400)", async () => {
    const f = status(200, { content: [{ type: "text", text: '{"k1":"Hola"}' }], stop_reason: "end_turn" });
    vi.stubGlobal("fetch", f);
    await new AnthropicProvider("sk-test", "claude-haiku-4-5").translate(req);
    expect(JSON.parse((f.mock.calls[0] as any)[1].body).output_config).toBeUndefined();
  });

  it("a thinking block before the answer is skipped", async () => {
    vi.stubGlobal("fetch", status(200, { content: [{ type: "thinking", thinking: "" }, { type: "text", text: '{"k1":"Hola"}' }], stop_reason: "end_turn" }));
    const out = await new AnthropicProvider("sk-test").translate(req);
    expect(out.translations.get("k1")).toBe("Hola");
  });

  it("a refusal fails the batch once — it is not split and re-sent string by string", async () => {
    const f = status(200, { content: [], stop_reason: "refusal", usage: { input_tokens: 50, output_tokens: 0 } });
    vi.stubGlobal("fetch", f);
    const err = await new AnthropicProvider("sk-test").translate(req).catch((e) => e);
    const { ResponseFormatError } = await import("../../src/ai/provider");
    expect(err).toBeInstanceOf(Error);
    expect(err).not.toBeInstanceOf(ResponseFormatError);
    expect(err.message).toMatch(/declined/i);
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

  it("a blank configured model means the default (\"\" would match every error message)", async () => {
    const { createProvider } = await import("../../src/ai/provider");
    const f = status(400, { error: { message: "User location is not supported for the API use." } });
    vi.stubGlobal("fetch", f);
    const err = await createProvider("openai", "sk-test", "  ").translate(req).catch((e) => e);
    expect(JSON.parse((f.mock.calls[0] as any)[1].body).model).toBe("gpt-4o-mini");
    expect(err.code).not.toBe(ExitCode.CONFIG_ERROR);
  });

  it("the default's 404 also allows that the key may not be allowed to use it (OpenAI project allowlists)", async () => {
    vi.stubGlobal("fetch", status(404, { error: { message: "does not exist or you do not have access to it", code: "model_not_found" } }));
    const err = await new OpenAIProvider("sk-test").translate(req).catch((e) => e);
    expect(err.message).toMatch(/can't use it/);
  });

  it("deprecation wording and a model_not_found code are recognised too", async () => {
    vi.stubGlobal("fetch", status(400, { error: { message: "The model old-model-1 was deprecated and is no longer accessible" } }));
    expect((await new GrokProvider("x-test", "old-model-1").translate(req).catch((e) => e)).code).toBe(ExitCode.CONFIG_ERROR);
    vi.stubGlobal("fetch", status(400, { error: { message: "invalid model ID", code: "model_not_found" } }));
    expect((await new OpenAIProvider("sk-test", "gpt-x").translate(req).catch((e) => e)).code).toBe(ExitCode.CONFIG_ERROR);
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
