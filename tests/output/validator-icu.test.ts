import { describe, it, expect } from "vitest";
import { validateTranslation } from "../../src/output/validator";

// R4 (audit BT-5, E2-7): for next-intl, validate translations with the SAME ICU
// parser next-intl runs — anything accepted here renders; anything that would
// throw or silently drop a value/tag is rejected. Missing CLDR plural
// categories are a WARNING (ICU falls back to `other`) — never a dropped string.

const v = (original: string, translated: string, locale = "es", format: "next-intl" | "i18next" = "next-intl") =>
  validateTranslation("k", original, translated, locale, format);

describe("next-intl: markup tags must survive intact", () => {
  it("rejects a renamed tag (t.rich would throw on the unknown <enlace>)", () => {
    expect(v("Read the <a>terms</a>", "Lee los <enlace>términos</enlace>").valid).toBe(false);
  });
  it("rejects a dropped tag", () => {
    expect(v("Read the <a>terms</a>", "Lee los términos").valid).toBe(false);
  });
  it("rejects an unclosed or mismatched tag", () => {
    expect(v("Read the <a>terms</a>", "Lee los <a>términos").valid).toBe(false);
    expect(v("Read the <a>terms</a> <b>now</b>", "Lee los <a>términos</b> <b>ya</a>").valid).toBe(false);
  });
  it("accepts translated tag content and reordered tags", () => {
    expect(v("Read the <a>terms</a> and <b>policy</b>", "Lee la <b>política</b> y los <a>términos</a>").valid).toBe(true);
  });
});

describe("next-intl: ICU syntax and arguments", () => {
  it("rejects an apostrophe that quotes away a placeholder (French elision)", () => {
    expect(v("Edit {item}", "Modifier l'{item}", "fr").valid).toBe(false);
  });
  it("rejects a translated argument type / name", () => {
    expect(v("Hello {name}", "Hola {name, nombre}").valid).toBe(false);
    expect(v("Hello {name}", "Hola {nombre}").valid).toBe(false);
  });
  it("rejects a message that doesn't parse", () => {
    expect(v("Hello {name}", "Hola {name").valid).toBe(false);
  });
  it("accepts a correct translation", () => {
    expect(v("Hello {name}, you have {count, plural, =1 {1 item} other {# items}}", "Hola {name}, tienes {count, plural, =1 {1 elemento} one {# elemento} many {# elementos} other {# elementos}}").valid).toBe(true);
  });
});

describe("E2-7: plural categories — warn, never drop the string", () => {
  const original = "{count, plural, =1 {1 file} other {# files}}";
  it("accepts a Spanish plural without `many` (warning only)", () => {
    const r = v(original, "{count, plural, =1 {1 archivo} one {# archivo} other {# archivos}}", "es");
    expect(r.valid).toBe(true);
    expect(r.warnings.join(" ")).toMatch(/many/);
  });
  it("accepts a German plural using only =1/other (warning only)", () => {
    const r = v(original, "{count, plural, =1 {1 Datei} other {# Dateien}}", "de");
    expect(r.valid).toBe(true);
  });
  it("accepts an Arabic plural missing `few` with a warning", () => {
    const r = v(original, "{count, plural, zero {لا ملفات} one {ملف} two {ملفان} many {# ملفاً} other {# ملف}}", "ar");
    expect(r.valid).toBe(true);
    expect(r.warnings.join(" ")).toMatch(/few/);
  });
  it("still rejects a plural that loses its `other` case or its structure", () => {
    expect(v(original, "{count, plural, one {# archivo}}", "es").valid).toBe(false);
    expect(v(original, "# archivos", "es").valid).toBe(false);
  });
});

describe("i18next is not ICU", () => {
  it("allows an apostrophe before a placeholder (it's literal in i18next)", () => {
    expect(v("Edit {item}", "Modifier l'{item}", "fr", "i18next").valid).toBe(true);
  });
});
