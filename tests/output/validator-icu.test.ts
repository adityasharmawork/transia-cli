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
  it("accepts a Spanish plural without `many` — and no longer warns (es many is only 1,000,000+; cycle 4)", () => {
    const r = v(original, "{count, plural, =1 {1 archivo} one {# archivo} other {# archivos}}", "es");
    expect(r.valid).toBe(true);
    expect(r.warnings.join(" ")).not.toMatch(/many/);
  });
  it("accepts a Russian plural missing `few` (warning only)", () => {
    const r = v(original, "{count, plural, =1 {1 файл} one {# файл} many {# файлов} other {# файла}}", "ru");
    expect(r.valid).toBe(true);
    expect(r.warnings.join(" ")).toMatch(/few/);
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

describe("R4 review — validator", () => {
  it("#2 a translation that doesn't parse is rejected even if the original doesn't parse", () => {
    const broken = "{count, plural, =1 {1 file in 'Downloads'} other {# files}}";
    expect(v(broken, "{count, plural, =1 {1 Datei in 'Downloads'} other {# Dateien}}", "de").valid).toBe(false);
  });
  it("#3 {count} inside a plural branch is fine; a top-level type change is not", () => {
    const original = "{count, plural, =1 {1 item} other {# items}}";
    expect(v(original, "{count, plural, =1 {1 Artikel} other {{count} Artikel}}", "de").valid).toBe(true);
    expect(v("Hello {name}", "{name, select, other {Hallo {name}}}", "de").valid).toBe(false);
  });
  it("#8 =1 covers `one` where one means exactly 1 (de), not where it doesn't (fr)", () => {
    const original = "{count, plural, =1 {1 file} other {# files}}";
    expect(v(original, "{count, plural, =1 {1 Datei} other {# Dateien}}", "de").warnings).toEqual([]);
    expect(v(original, "{count, plural, =1 {1 fichier} other {# fichiers}}", "fr").warnings.join(" ")).toMatch(/one/);
  });
  it("#8 an added <br/> (rendered as literal text) is warned about", () => {
    expect(v("First line. Second line.", "Première ligne.<br/>Deuxième ligne.", "fr").warnings.join(" ")).toMatch(/br/);
  });
});

describe("R7 — markup inside plural/select branches", () => {
  const original =
    "{count, plural, =1 {<strong>{actor}</strong> deployed 1 file.} other {<strong>{actor}</strong> deployed # files.}}";
  it("accepts a locale with fewer branches (ja: other only) — fewer tag copies is fine", () => {
    expect(v(original, "{count, plural, other {<strong>{actor}</strong>が#個のファイルをデプロイしました。}}", "ja").valid).toBe(true);
  });
  it("accepts a locale with more branches (ar) — more tag copies is fine", () => {
    const ar =
      "{count, plural, =1 {<strong>{actor}</strong> نشر ملفًا.} zero {<strong>{actor}</strong> لم ينشر.} one {<strong>{actor}</strong> نشر ملفًا.} two {<strong>{actor}</strong> نشر ملفين.} few {<strong>{actor}</strong> نشر # ملفات.} many {<strong>{actor}</strong> نشر # ملفًا.} other {<strong>{actor}</strong> نشر # ملف.}}";
    expect(v(original, ar, "ar").valid).toBe(true);
  });
  it("still rejects a renamed or dropped tag inside branches", () => {
    expect(v(original, "{count, plural, other {<b>{actor}</b> deployed # files.}}", "de").valid).toBe(false);
    expect(v(original, "{count, plural, =1 {{actor} deployed 1 file.} other {{actor} deployed # files.}}", "de").valid).toBe(false);
  });
});

describe("R7 review — select keys", () => {
  const original = "{status, select, active {Running} other {Stopped}}";
  it("rejects a translated select key (it would silently fall back to other)", () => {
    expect(v(original, "{status, select, activo {En marcha} other {Detenido}}").valid).toBe(false);
  });
  it("accepts translated branch text with the same keys", () => {
    expect(v(original, "{status, select, active {En marcha} other {Detenido}}").valid).toBe(true);
  });
});

describe("R8 — quiet validation (catalog seeding)", () => {
  it("quiet mode returns warnings without printing them", async () => {
    const { vi } = await import("vitest");
    const spy = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    // ru with no few/many form: a real warning
    const r = validateTranslation("catalog", "{count, plural, =1 {1 file} other {# files}}", "{count, plural, =1 {1 файл} other {# файла}}", "ru", "next-intl", { quiet: true });
    expect(r.warnings.length).toBeGreaterThan(0);
    expect(spy).not.toHaveBeenCalled();
    spy.mockRestore();
  });
});
