import { describe, it, expect } from "vitest";
import { buildTranslationPrompt } from "../../src/ai/prompts";

const base = {
  sourceLocale: "en",
  targetLocale: "es",
  strings: [{ key: "k1", original: "Sign up now" }],
};

describe("buildTranslationPrompt — glossary, do-not-translate, formality", () => {
  it("includes glossary terms and their required translations", () => {
    const { system } = buildTranslationPrompt({
      ...base,
      glossary: { "Sign up": "Regístrate" },
    });
    expect(system).toContain("Sign up");
    expect(system).toContain("Regístrate");
    expect(system).toMatch(/consisten|glossary|exact/i);
  });

  it("lists do-not-translate terms to keep verbatim", () => {
    const { system } = buildTranslationPrompt({ ...base, doNotTranslate: ["Transia", "GitHub"] });
    expect(system).toContain("Transia");
    expect(system).toContain("GitHub");
    expect(system).toMatch(/do not translate|unchanged|verbatim/i);
  });

  it("adds a formal-register instruction when formality=formal, none when omitted", () => {
    expect(buildTranslationPrompt({ ...base, formality: "formal" }).system).toMatch(
      /formal register/i,
    );
    expect(buildTranslationPrompt(base).system).not.toMatch(/formal register/i);
  });

  it("does not keep the contradictory 'match the original's formality' base rule when formality is set", () => {
    // base rule still applies when no explicit formality is configured…
    expect(buildTranslationPrompt(base).system).toMatch(/same tone and formality/i);
    // …but a configured register must not fight a 'match the original' instruction.
    expect(buildTranslationPrompt({ ...base, formality: "informal" }).system).not.toMatch(
      /same tone and formality/i,
    );
  });

  it("still returns a JSON-only instruction and includes the strings to translate", () => {
    const { system, user } = buildTranslationPrompt(base);
    expect(system).toMatch(/JSON/);
    expect(user).toContain("Sign up now");
  });

  it("instructs the model to expand ICU plural categories for the target locale", () => {
    const { system } = buildTranslationPrompt(base);
    expect(system).toMatch(/plural/i);
    expect(system).toMatch(/categor/i); // mentions producing the locale's plural categories
  });
});

describe("buildTranslationPrompt — ICU quoting (R4)", () => {
  it("tells the model to keep '{'-quoted segments and never put a straight apostrophe before { or <", () => {
    const { system } = buildTranslationPrompt(base);
    expect(system).toMatch(/'\{'/); // keep apostrophe-quoted literal segments as-is
    expect(system).toMatch(/’/); // typographic apostrophe for elision before a placeholder
  });
});

describe("buildTranslationPrompt — ICU rule is next-intl only (R4 review #9)", () => {
  it("omits the ICU quoting rule for i18next", () => {
    const { system } = buildTranslationPrompt({ ...base, format: "i18next" });
    expect(system).not.toMatch(/ICU MessageFormat: text wrapped/);
  });
});
