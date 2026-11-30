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
