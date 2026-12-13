import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, readFileSync, rmSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { toI18nextPluralEntries, foldI18nextPlurals } from "../../src/output/i18next-plural";
import { writeMergedCatalogs } from "../../src/output/formats";
import { readCatalogs } from "../../src/output/reader";
import { generateKey, hashString } from "../../src/utils/crypto";
import type { TransiaConfig, TransiaState } from "../../src/state/schema";

// R14 — i18next plural forms. Internally a plural is one ICU message (what the
// translator and validator handle for every locale); an i18next catalog stores
// it as key_one / key_few / key_many / key_other ({{count}}), which i18next
// resolves per locale with Intl.PluralRules.

const EN = "{count, plural, =0 {No files} =1 {One file} other {# files}}";
const RU = "{count, plural, =0 {Нет файлов} =1 {Один файл} one {# файл} few {# файла} many {# файлов} other {# файла}}";

describe("toI18nextPluralEntries — one ICU plural → i18next suffix keys", () => {
  it("English: =0 → _zero, =1 → _one (en's one is exactly 1), # → {{count}}", () => {
    expect(toI18nextPluralEntries(EN, "en")).toEqual({ zero: "No files", one: "One file", other: "{{count}} files" });
  });

  it("Russian: CLDR one/few/many/other (one also covers 21, 31…, so it uses the `one` arm, not =1)", () => {
    expect(toI18nextPluralEntries(RU, "ru")).toEqual({
      zero: "Нет файлов",
      one: "{{count}} файл",
      few: "{{count}} файла",
      many: "{{count}} файлов",
      other: "{{count}} файла",
    });
  });

  it("a missing category falls back to other; Japanese has only other", () => {
    expect(toI18nextPluralEntries("{count, plural, one {# файл} other {# файла}}", "ru")).toEqual({
      one: "{{count}} файл",
      few: "{{count}} файла",
      many: "{{count}} файла",
      other: "{{count}} файла",
    });
    expect(toI18nextPluralEntries("{count, plural, =1 {1件} other {#件}}", "ja")).toEqual({ other: "{{count}}件" });
  });

  it("French (one = 0 and 1) without a `one` form: a literal =1 serves _one and count 0 goes to _zero", () => {
    // Found in a real Gemini run: fr came back as =1 {Il reste 1 tâche} — used for
    // `one` it rendered "Il reste 1 tâche" for 0 tasks.
    const fr = toI18nextPluralEntries("{count, plural, =1 {Il reste 1 tâche} other {Il reste # tâches}}", "fr")!;
    expect(fr.one).toBe("Il reste 1 tâche");
    expect(fr.zero).toBe("Il reste {{count}} tâches");
    // A =1 form that shows the count is right for every `one` number.
    const fr2 = toI18nextPluralEntries("{count, plural, =1 {# tâche restante} other {# tâches restantes}}", "fr")!;
    expect(fr2.one).toBe("{{count}} tâche restante");
    expect(fr2.zero).toBeUndefined();
  });

  it("Russian (one = 1, 21, 31 …) without a `one` form: a literal =1 would show the wrong number → other", () => {
    const ru = toI18nextPluralEntries("{count, plural, =1 {Одно сообщение} other {# сообщения}}", "ru")!;
    expect(ru.one).toBe("{{count}} сообщения");
    const ru2 = toI18nextPluralEntries("{count, plural, =1 {# сообщение} other {# сообщения}}", "ru")!;
    expect(ru2.one).toBe("{{count}} сообщение");
  });

  it("a literal `one` form from the model is never used where one also means 21, 31 … (real Gemini output)", () => {
    // ru: `one {Одно сообщение}` rendered "Одно сообщение" for 21 messages.
    const ru = toI18nextPluralEntries(
      "{count, plural, =0 {Нет сообщений} =1 {Одно сообщение} one {Одно сообщение} few {# сообщения} many {# сообщений} other {# сообщения}}",
      "ru",
    )!;
    expect(ru.one).toBe("{{count}} сообщения");
    // …but a `one` form that shows the count is preferred over a literal =1.
    expect(toI18nextPluralEntries("{count, plural, =1 {Одно сообщение} one {# сообщение} other {# сообщения}}", "ru")!.one).toBe(
      "{{count}} сообщение",
    );
    // fr: a literal one-form is right for 1; 0 is routed to _zero.
    const fr = toI18nextPluralEntries("{count, plural, one {Un message} other {# messages}}", "fr")!;
    expect(fr.one).toBe("Un message");
    expect(fr.zero).toBe("{{count}} messages");
  });

  it("other placeholders become {{name}}", () => {
    expect(toI18nextPluralEntries("{count, plural, =1 {{name} has one file} other {{name} has # files}}", "en")).toEqual({
      one: "{{name}} has one file",
      other: "{{name}} has {{count}} files",
    });
  });

  it("not a whole-message `count` plural → null (written as a plain string)", () => {
    expect(toI18nextPluralEntries("Hello {name}", "en")).toBeNull();
    expect(toI18nextPluralEntries("You have {count, plural, one {# file} other {# files}} left", "en")).toBeNull();
    expect(toI18nextPluralEntries("{n, plural, one {# file} other {# files}}", "en")).toBeNull();
  });
});

describe("foldI18nextPlurals — suffix keys back into one message", () => {
  const k = generateKey(EN, hashString(EN));
  it("the source catalog folds back to EXACTLY the extracted message (ownership holds)", () => {
    const flat = { [`${k}_zero`]: "No files", [`${k}_one`]: "One file", [`${k}_other`]: "{count} files", other_key: "x" };
    expect(foldI18nextPlurals(flat, "en")).toEqual({ [k]: EN, other_key: "x" });
  });

  it("a target locale folds to its CLDR keywords", () => {
    const flat = {
      [`${k}_zero`]: "Нет файлов",
      [`${k}_one`]: "{count} файл",
      [`${k}_few`]: "{count} файла",
      [`${k}_many`]: "{count} файлов",
      [`${k}_other`]: "{count} файла",
    };
    expect(foldI18nextPlurals(flat, "ru")).toEqual({
      [k]: "{count, plural, =0 {Нет файлов} one {# файл} few {# файла} many {# файлов} other {# файла}}",
    });
  });

  it("the user's own suffix keys (not Transia-shaped) are left alone", () => {
    const flat = { item_one: "{count} item", item_other: "{count} items" };
    expect(foldI18nextPlurals(flat, "en")).toEqual(flat);
  });
});

describe("i18next catalogs round-trip plurals through writeMergedCatalogs + readCatalogs", () => {
  let root: string;
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "transia-i18n-plural-"));
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  const config: TransiaConfig = {
    version: 2,
    sourceLocale: "en",
    targetLocales: ["ru"],
    provider: { name: "gemini" },
    include: ["src/**/*.tsx"],
    exclude: [],
    output: { format: "i18next", path: "locales" },
    routing: "cookie",
  };
  const hash = hashString(EN);
  const key = generateKey(EN, hash);
  const state: TransiaState = {
    version: 2,
    lastRun: "2026-12-13T00:00:00.000Z",
    strings: {
      [hash]: {
        original: EN,
        context: null,
        sources: ["src/App.tsx:3"],
        translations: { ru: { value: RU, translatedAt: "2026-12-13T00:00:00.000Z", provider: "gemini" } },
      },
    },
  };

  it("writes suffix keys and reads them back as one message per key", () => {
    writeMergedCatalogs(root, state, config, ["ru"], { force: false, prune: false, live: new Map([[hash, EN]]) });
    const en = JSON.parse(readFileSync(resolve(root, "locales/en/translation.json"), "utf-8"));
    const ru = JSON.parse(readFileSync(resolve(root, "locales/ru/translation.json"), "utf-8"));
    expect(en).toEqual({ [`${key}_one`]: "One file", [`${key}_other`]: "{{count}} files", [`${key}_zero`]: "No files" });
    expect(ru[`${key}_many`]).toBe("{{count}} файлов");
    expect(ru[key]).toBeUndefined();
    const back = readCatalogs(resolve(root, "locales"), "i18next", ["en", "ru"]);
    expect(back.get("en")).toEqual({ [key]: EN });
    expect(back.get("ru")?.[key]).toContain("many {# файлов}");
  });

  it("a second write is a no-op, and --prune removes every suffix key of a dead plural", () => {
    writeMergedCatalogs(root, state, config, ["ru"], { force: false, prune: false, live: new Map([[hash, EN]]) });
    const first = readFileSync(resolve(root, "locales/ru/translation.json"), "utf-8");
    writeMergedCatalogs(root, state, config, ["ru"], { force: false, prune: false, live: new Map([[hash, EN]]) });
    expect(readFileSync(resolve(root, "locales/ru/translation.json"), "utf-8")).toBe(first);
    writeMergedCatalogs(root, { ...state, strings: {} }, config, ["ru"], { force: false, prune: true, live: new Map() });
    const ru = JSON.parse(readFileSync(resolve(root, "locales/ru/translation.json"), "utf-8"));
    expect(Object.keys(ru).filter((k) => k.startsWith(key))).toEqual([]);
  });

  it("a hand-written plural the user keeps under their own key is never touched", () => {
    mkdirSync(resolve(root, "locales/ru"), { recursive: true });
    writeFileSync(resolve(root, "locales/ru/translation.json"), JSON.stringify({ cart_one: "{{count}} товар", cart_other: "{{count}} товара" }));
    writeMergedCatalogs(root, state, config, ["ru"], { force: false, prune: true, live: new Map([[hash, EN]]) });
    const ru = JSON.parse(readFileSync(resolve(root, "locales/ru/translation.json"), "utf-8"));
    expect(ru.cart_one).toBe("{{count}} товар");
    expect(ru.cart_other).toBe("{{count}} товара");
  });
});

describe("validator (i18next): =1 covers `one` where one means exactly 1", () => {
  it("no 'missing one' warning for es/pl, still for fr", async () => {
    const { validateTranslation } = await import("../../src/output/validator");
    const src = "{count, plural, =1 {# task left} other {# tasks left}}";
    const warn = (t: string, l: string) => validateTranslation("k", src, t, l, "i18next", { quiet: true }).warnings.join(" ");
    expect(warn("{count, plural, =1 {Queda # tarea} other {Quedan # tareas}}", "es")).not.toMatch(/\bone\b/);
    expect(warn("{count, plural, =1 {# zadanie} few {# zadania} many {# zadań} other {# zadania}}", "pl")).not.toMatch(/\bone\b/);
    expect(warn("{count, plural, =1 {# tâche} other {# tâches}}", "fr")).toMatch(/\bone\b/);
  });
});

describe("validator: a literal `one` form where one isn't just 1 (both formats)", () => {
  it("warns for ru (21, 31 … would read 'one'), not for es or for a #-form", async () => {
    const { validateTranslation } = await import("../../src/output/validator");
    const src = "{count, plural, =1 {One message} other {# messages}}";
    const w = (t: string, l: string, f: "i18next" | "next-intl") =>
      validateTranslation("k", src, t, l, f, { quiet: true }).warnings.join(" ");
    const ruLiteral = "{count, plural, =1 {Одно сообщение} one {Одно сообщение} few {# сообщения} many {# сообщений} other {# сообщения}}";
    expect(w(ruLiteral, "ru", "i18next")).toMatch(/"one" form.*#/);
    expect(w(ruLiteral, "ru", "next-intl")).toMatch(/"one" form.*#/);
    expect(w("{count, plural, =1 {Одно сообщение} one {# сообщение} few {# сообщения} many {# сообщений} other {# сообщения}}", "ru", "next-intl")).not.toMatch(/"one" form/);
    expect(w("{count, plural, =1 {Un mensaje} one {Un mensaje} other {# mensajes}}", "es", "next-intl")).not.toMatch(/"one" form/);
  });
});
