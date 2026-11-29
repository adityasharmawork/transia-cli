import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { writeMergedCatalogs } from "../../src/output/formats";
import { generateKey } from "../../src/utils/crypto";
import { pruneRemovedStrings } from "../../src/state/manager";
import type { TransiaConfig, TransiaState } from "../../src/state/schema";

// R2a (audit BT-1, BT-3, BT-4, BT-9): Transia must never delete or rewrite
// content it does not own in the committed locale files.

const HASH = "deadbeefcafe";
const ORIGINAL = "Hello there";
const KEY = generateKey(ORIGINAL, HASH);
const STALE_KEY = generateKey("Old headline text", "0123456789ab");

const config = (format: "next-intl" | "i18next" = "next-intl"): TransiaConfig => ({
  version: 2,
  sourceLocale: "en",
  targetLocales: ["es"],
  provider: { name: "gemini" },
  include: ["**/*.tsx"],
  exclude: [],
  output: { format, path: "locales" },
  routing: "cookie",
});

const state = (withEs = true): TransiaState => ({
  version: 2,
  lastRun: "2026-11-30T00:00:00.000Z",
  strings: {
    [HASH]: {
      original: ORIGINAL,
      context: null,
      sources: ["app/page.tsx:3"],
      translations: withEs
        ? { es: { value: "Hola (auto)", translatedAt: "2026-11-30T00:00:00.000Z", provider: "gemini" } }
        : {},
    },
  },
});

const emptyState = (): TransiaState => ({ version: 2, lastRun: "2026-11-30T00:00:00.000Z", strings: {} });

/** The strings extracted from source on THIS run (hash → original). */
const live = new Map([[HASH, ORIGINAL]]);

describe("R2a — catalogs: preserve what Transia does not own", () => {
  let root: string;
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "transia-datasafety-"));
    mkdirSync(join(root, "locales"), { recursive: true });
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  const file = (locale: string, format: "next-intl" | "i18next" = "next-intl") =>
    format === "next-intl"
      ? resolve(root, "locales", `${locale}.json`)
      : resolve(root, "locales", locale, "translation.json");
  const read = (locale: string, format: "next-intl" | "i18next" = "next-intl") =>
    JSON.parse(readFileSync(file(locale, format), "utf-8"));
  const put = (locale: string, data: unknown, format: "next-intl" | "i18next" = "next-intl") => {
    mkdirSync(resolve(file(locale, format), ".."), { recursive: true });
    writeFileSync(file(locale, format), JSON.stringify(data, null, 2));
  };

  it("BT-1: keeps hand-written nested namespaces and non-string values (next-intl)", () => {
    const hand = { Nav: { home: "Home", about: "About" }, Hero: { title: "Ship faster" }, count: 3 };
    put("en", hand);
    put("es", { Nav: { home: "Inicio", about: "Acerca de" } });

    writeMergedCatalogs(root, state(), config(), ["es"], { force: false, prune: false, live });

    const en = read("en");
    expect(en.Nav).toEqual({ home: "Home", about: "About" });
    expect(en.Hero).toEqual({ title: "Ship faster" });
    expect(en.count).toBe(3);
    expect(en[KEY]).toBe(ORIGINAL);
    const es = read("es");
    expect(es.Nav).toEqual({ home: "Inicio", about: "Acerca de" });
    expect(es[KEY]).toBe("Hola (auto)");
  });

  it("BT-9: i18next keeps arrays/numbers and does not rewrite a literal {curly} in an existing value", () => {
    put("en", { steps: ["One", "Two"], max: 5, code: "Use {curly} braces literally" }, "i18next");

    writeMergedCatalogs(root, state(), config("i18next"), ["es"], { force: false, prune: false, live });

    const en = read("en", "i18next");
    expect(en.steps).toEqual(["One", "Two"]);
    expect(en.max).toBe(5);
    expect(en.code).toBe("Use {curly} braces literally");
    expect(en[KEY]).toBe(ORIGINAL);
  });

  it("writes the source catalog from this run's extraction even when no translation landed", () => {
    writeMergedCatalogs(root, emptyState(), config(), ["es"], { force: false, prune: false, live });
    expect(read("en")[KEY]).toBe(ORIGINAL);
  });

  it("BT-3: prune keeps a human-reviewed translation for a string that still exists in source", () => {
    put("en", { [KEY]: ORIGINAL });
    put("es", { [KEY]: "Hola (REVISADO)" });
    // Fresh clone: state has no es translation for this key.
    writeMergedCatalogs(root, state(false), config(), ["es"], { force: false, prune: true, live });
    expect(read("es")[KEY]).toBe("Hola (REVISADO)");
  });

  it("BT-3: --force --prune after a failed run keeps the source catalog and existing translations", () => {
    put("en", { [KEY]: ORIGINAL });
    put("es", { [KEY]: "Hola (REVISADO)" });
    writeMergedCatalogs(root, emptyState(), config(), ["es"], { force: true, prune: true, live });
    expect(read("en")[KEY]).toBe(ORIGINAL);
    expect(read("es")[KEY]).toBe("Hola (REVISADO)");
  });

  it("BT-4: prune removes Transia keys whose source string is gone, never hand-written keys", () => {
    put("en", { [KEY]: ORIGINAL, [STALE_KEY]: "Old headline text", Nav: { home: "Home" }, welcome_back: "Hi" });
    put("es", { [KEY]: "Hola", [STALE_KEY]: "Titular viejo", Nav: { home: "Inicio" }, welcome_back: "Hola" });

    writeMergedCatalogs(root, state(), config(), ["es"], { force: false, prune: true, live });

    for (const locale of ["en", "es"]) {
      const cat = read(locale);
      expect(cat).not.toHaveProperty(STALE_KEY);
      expect(cat).toHaveProperty(KEY);
      expect(cat).toHaveProperty("Nav");
      expect(cat).toHaveProperty("welcome_back");
    }
  });

  it("without prune, a stale Transia key is kept (non-destructive default)", () => {
    put("es", { [STALE_KEY]: "Titular viejo" });
    writeMergedCatalogs(root, state(), config(), ["es"], { force: false, prune: false, live });
    expect(read("es")[STALE_KEY]).toBe("Titular viejo");
  });
});

describe("R2a — state: --prune drops strings removed from source (BT-4)", () => {
  it("removes state entries whose hash was not extracted this run", () => {
    const s = state();
    s.strings["0123456789ab"] = { original: "Old headline text", context: null, sources: [], translations: {} };
    const removed = pruneRemovedStrings(s, new Set([HASH]));
    expect(removed).toBe(1);
    expect(Object.keys(s.strings)).toEqual([HASH]);
  });
});
