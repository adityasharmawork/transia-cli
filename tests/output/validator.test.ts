import { describe, it, expect } from "vitest";
import { validateTranslation } from "../../src/output/validator";

describe("validateTranslation — placeholder & brace integrity", () => {
  it("rejects a translation that drops a placeholder (error, not warning)", () => {
    const r = validateTranslation("k", "Hi {name}", "Hola");
    expect(r.valid).toBe(false);
    expect(r.errors.join(" ")).toMatch(/name/);
  });

  it("rejects a translation that adds a placeholder not in the original", () => {
    const r = validateTranslation("k", "Hello", "Hola {x}");
    expect(r.valid).toBe(false);
  });

  it("allows placeholder reordering (same multiset)", () => {
    const r = validateTranslation("k", "{a} and {b}", "{b} y {a}");
    expect(r.valid).toBe(true);
  });

  it("rejects unbalanced braces", () => {
    const r = validateTranslation("k", "Hi {name}", "Hola {name");
    expect(r.valid).toBe(false);
  });

  it("passes a clean translation with matching placeholders", () => {
    const r = validateTranslation("k", "Hi {name}", "Hola {name}");
    expect(r.valid).toBe(true);
    expect(r.errors).toEqual([]);
  });

  it("accepts a correctly translated ICU plural (compares top-level arg, not sub-messages)", () => {
    const r = validateTranslation(
      "k",
      "{count, plural, one {# item} other {# items}}",
      "{count, plural, one {# artículo} other {# artículos}}",
    );
    expect(r.valid).toBe(true);
  });

  it("rejects an ICU plural that drops the top-level argument", () => {
    const r = validateTranslation(
      "k",
      "{count, plural, one {# item} other {# items}}",
      "varios artículos",
    );
    expect(r.valid).toBe(false);
  });

  it("rejects misnested braces even when open/close counts match", () => {
    const r = validateTranslation("k", "hello", "}name{");
    expect(r.valid).toBe(false);
  });
});

describe("validateTranslation — ICU plural categories per target locale", () => {
  const PLURAL_EN = "{count, plural, one {# item} other {# items}}";

  it("warns (never rejects) when the translation is missing plural categories the locale requires", () => {
    // Arabic needs zero/one/two/few/many/other — this only has one/other. ICU
    // falls back to `other`; rejecting would leave NO translation (E2-7).
    const r = validateTranslation(
      "k",
      PLURAL_EN,
      "{count, plural, one {# عنصر} other {# عناصر}}",
      "ar",
    );
    expect(r.valid).toBe(true);
    expect(r.warnings.join(" ")).toMatch(/zero|two|few|many/);
  });

  it("accepts a complete set of the locale's plural categories", () => {
    const ar =
      "{count, plural, zero {لا شيء} one {# عنصر} two {عنصران} few {# عناصر} many {# عنصرًا} other {# عنصر}}";
    const r = validateTranslation("k", PLURAL_EN, ar, "ar");
    expect(r.valid).toBe(true);
  });

  it("accepts an other-only locale (Japanese)", () => {
    const r = validateTranslation("k", PLURAL_EN, "{count, plural, other {# 個}}", "ja");
    expect(r.valid).toBe(true);
  });

  it("errors when a plural message loses its plural structure entirely", () => {
    const r = validateTranslation("k", PLURAL_EN, "algunos artículos", "es");
    expect(r.valid).toBe(false);
  });

  it("skips plural-category checks for non-plural messages", () => {
    const r = validateTranslation("k", "Hi {name}", "Hola {name}", "ar");
    expect(r.valid).toBe(true);
  });

  it("recognizes a `=1`/other source (the F7 form) as a plural and still checks categories", () => {
    const src = "{count, plural, =1 {1 item} other {# items}}";
    const bad = validateTranslation(
      "k",
      src,
      "{count, plural, =1 {# عنصر} other {# عناصر}}",
      "ar",
    );
    expect(bad.valid).toBe(true); // still a plural (=1/other) — accepted…
    expect(bad.warnings.join(" ")).toMatch(/few/); // …with a warning for the missing Arabic forms
    const good = validateTranslation(
      "k",
      src,
      "{count, plural, =1 {# عنصر} zero {لا} one {# عنصر} two {عنصران} few {# عناصر} many {# عنصرًا} other {# عنصر}}",
      "ar",
    );
    expect(good.valid).toBe(true);
  });
});
