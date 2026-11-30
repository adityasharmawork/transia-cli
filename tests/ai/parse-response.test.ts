import { describe, it, expect } from "vitest";
import { parseTranslationJson, ResponseFormatError } from "../../src/ai/provider";

// R8 / BT-7: model output varies — fences, a preamble mentioning {name}, a
// trailing note, a wrapper object. Parse what's there; never guess.
describe("parseTranslationJson", () => {
  it("plain JSON", () => {
    expect(parseTranslationJson('{"k1":"Hola"}')).toEqual({ k1: "Hola" });
  });
  it("fenced JSON with a trailing note", () => {
    expect(parseTranslationJson('```json\n{"k1":"Hola {name}"}\n```\nNote: kept {name} as-is.')).toEqual({ k1: "Hola {name}" });
  });
  it("a preamble that mentions {name} before the object", () => {
    expect(parseTranslationJson('I kept {name} unchanged. Here you go:\n{"k1":"Hola {name}","k2":"Adiós"}')).toEqual({
      k1: "Hola {name}",
      k2: "Adiós",
    });
  });
  it("unwraps a single wrapper object", () => {
    expect(parseTranslationJson('{"translations":{"k1":"Hola"}}')).toEqual({ k1: "Hola" });
  });
  it("keeps only string values", () => {
    expect(parseTranslationJson('{"k1":"Hola","k2":3}')).toEqual({ k1: "Hola" });
  });
  it("no JSON object → ResponseFormatError", () => {
    expect(() => parseTranslationJson("Sorry, I can't do that.")).toThrow(ResponseFormatError);
    expect(() => parseTranslationJson('{"k1":"Hola"')).toThrow(ResponseFormatError);
  });
});

describe("R8a review — choose the RIGHT object", () => {
  it("#1 an echo of the input before the answer: the answer wins", () => {
    expect(parseTranslationJson('Input:\n{"k1":"Hello {name}"}\nOutput:\n{"k1":"Hola {name}"}', ["k1"])).toEqual({ k1: "Hola {name}" });
  });
  it("#1 a format example in the preamble doesn't win", () => {
    expect(parseTranslationJson('Format: {"key":"translation"}\n{"k1":"Hola","k2":"Adiós"}', ["k1", "k2"])).toEqual({ k1: "Hola", k2: "Adiós" });
  });
  it("#6 a wrapper with a sibling note is unwrapped", () => {
    expect(parseTranslationJson('{"translations":{"k1":"Hola"},"note":"done"}', ["k1"])).toEqual({ k1: "Hola" });
  });
  it("#6 an object with none of the expected keys is a format error (→ split), not 'all missing'", () => {
    expect(() => parseTranslationJson('{"note":"I could not translate"}', ["k1", "k2"])).toThrow(ResponseFormatError);
  });
  it("#10 linear on pathological input", () => {
    const t = Date.now();
    expect(() => parseTranslationJson("{".repeat(100_000), ["k1"])).toThrow(ResponseFormatError);
    expect(Date.now() - t).toBeLessThan(1500);
  });
});
