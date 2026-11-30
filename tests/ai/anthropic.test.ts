import { describe, it, expect, vi, afterEach } from "vitest";
import { AnthropicProvider } from "../../src/ai/anthropic";
import { ResponseFormatError } from "../../src/ai/provider";

const reply = (body: unknown) =>
  vi.fn(async () => new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } }));
const req = { strings: [{ key: "k1", original: "Hello" }], sourceLocale: "en", targetLocale: "es" };

describe("AnthropicProvider (BT-7)", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("asks for enough output tokens for a 50-string batch", async () => {
    const f = reply({ content: [{ type: "text", text: '{"k1":"Hola"}' }], stop_reason: "end_turn" });
    vi.stubGlobal("fetch", f);
    await new AnthropicProvider("sk-test").translate(req);
    const body = JSON.parse((f.mock.calls[0] as any)[1].body);
    expect(body.max_tokens).toBeGreaterThanOrEqual(8192);
  });

  it("a truncated reply (stop_reason max_tokens) is a ResponseFormatError (→ the batch is split)", async () => {
    vi.stubGlobal("fetch", reply({ content: [{ type: "text", text: '{"k1":"Hol' }], stop_reason: "max_tokens" }));
    await expect(new AnthropicProvider("sk-test").translate(req)).rejects.toBeInstanceOf(ResponseFormatError);
  });

  it("parses a fenced reply with a note", async () => {
    vi.stubGlobal("fetch", reply({ content: [{ type: "text", text: '```json\n{"k1":"Hola"}\n```\nDone {name}.' }], stop_reason: "end_turn" }));
    const out = await new AnthropicProvider("sk-test").translate(req);
    expect(out.translations.get("k1")).toBe("Hola");
  });
});

describe("R8a review — model output caps", () => {
  afterEach(() => vi.unstubAllGlobals());
  it("#2 a model with a lower output cap: a 400 about max_tokens retries once with a lower cap", async () => {
    let n = 0;
    const bodies: any[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_u: string, init: any) => {
        bodies.push(JSON.parse(init.body));
        if (++n === 1)
          return new Response(JSON.stringify({ error: { message: "max_tokens: 16000 > 4096, which is the maximum allowed number of output tokens for claude-3-haiku" } }), { status: 400 });
        return new Response(JSON.stringify({ content: [{ type: "text", text: '{"k1":"Hola"}' }], stop_reason: "end_turn" }), { status: 200 });
      }),
    );
    const out = await new AnthropicProvider("sk-test", "claude-3-haiku-20240307").translate(req);
    expect(out.translations.get("k1")).toBe("Hola");
    expect(bodies[1].max_tokens).toBeLessThanOrEqual(4096);
  });
  it("#3 a truncated reply still reports the tokens it cost", async () => {
    vi.stubGlobal("fetch", reply({ content: [{ type: "text", text: '{"k1":"Hol' }], stop_reason: "max_tokens", usage: { input_tokens: 100, output_tokens: 16000 } }));
    const err = await new AnthropicProvider("sk-test").translate(req).catch((e) => e);
    expect(err).toBeInstanceOf(ResponseFormatError);
    expect(err.tokensUsed).toBe(16100);
  });
});
