import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { validateTranslation } from "../../src/output/validator";

// Audit cycle 4 — fresh E2E on merged main (TS Next 15 shop, es/ru/ja/ar, cookie +
// SEO prefix modes). Everything rendered correctly; these are the clarity findings.

describe("C4-1/C4-2: no plural warnings for forms no realistic count reaches", () => {
  const w = (src: string, t: string, l: string, f: "next-intl" | "i18next" = "next-intl") =>
    validateTranslation("k", src, t, l, f, { quiet: true }).warnings.join(" ");
  const src = "{count, plural, =0 {No items} =1 {One item} other {# items}}";

  it("Spanish/French/Portuguese `many` (only for 1,000,000+) isn't demanded", () => {
    expect(w(src, "{count, plural, =0 {Nada} =1 {Un artículo} one {# artículo} other {# artículos}}", "es")).not.toMatch(/many/);
    expect(w(src, "{count, plural, =0 {Rien} =1 {Un article} one {# article} other {# articles}}", "fr", "i18next")).not.toMatch(/many/);
  });

  it("an exact =0 covers Arabic `zero` (which is exactly 0); Latvian's broader zero still needs its own form", () => {
    const ar = "{count, plural, =0 {لا عناصر} =1 {عنصر واحد} one {# عنصر} two {عنصران} few {# عناصر} many {# عنصرًا} other {# عنصر}}";
    expect(w(src, ar, "ar")).not.toMatch(/zero/);
    expect(w(src, "{count, plural, =0 {Nav} =1 {Viens} one {# vienums} other {# vienumi}}", "lv")).toMatch(/zero/);
  });

  it("a really missing form is still reported (ru few)", () => {
    expect(w(src, "{count, plural, =0 {Нет} =1 {Один} one {# товар} many {# товаров} other {# товара}}", "ru")).toMatch(/few/);
  });
});

describe("C4-5: setup's next steps list only what's left", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "transia-c4-steps-"));
    mkdirSync(join(dir, "app"), { recursive: true });
    mkdirSync(join(dir, "locales"), { recursive: true });
    writeFileSync(join(dir, "app/page.tsx"), "export default function P() { return <h1>Welcome home</h1>; }\n");
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));
  const config = {
    version: 2, sourceLocale: "en", targetLocales: ["es"], provider: { name: "gemini" },
    include: ["app/**/*.tsx", "components/**/*.tsx"], exclude: [], output: { format: "next-intl", path: "locales" }, routing: "cookie",
  } as any;

  it("a fresh project: translate, apply, widget", async () => {
    const { pendingNextSteps } = await import("../../src/commands/setup");
    expect((await pendingNextSteps(dir, config, false)).map((s) => s.command)).toEqual(["transia translate", "transia apply", "transia widget"]);
  });

  it("translated, applied, widget added: nothing left", async () => {
    const { pendingNextSteps } = await import("../../src/commands/setup");
    const { generateKey, hashString } = await import("../../src/utils/crypto");
    const key = generateKey("Welcome home", hashString("Welcome home"));
    writeFileSync(join(dir, "locales/en.json"), JSON.stringify({ [key]: "Welcome home" }));
    writeFileSync(join(dir, "locales/es.json"), JSON.stringify({ [key]: "Bienvenido" }));
    writeFileSync(join(dir, "app/page.tsx"), `import { useTranslations } from "next-intl";\nexport default function P() { const t = useTranslations(); return <h1>{t("${key}")}</h1>; }\n`);
    mkdirSync(join(dir, "components"));
    writeFileSync(join(dir, "components/TransiaLanguageSwitcher.tsx"), "export function TransiaLanguageSwitcher() { return null; }\n");
    expect(await pendingNextSteps(dir, config, false)).toEqual([]);
  });
});

describe("cycle-4 review — exact forms for i18next, and what counts as unmoved routes", () => {
  it("i18next stores an exact =2 as _two where two means exactly 2 (ar, he) — so the validator may accept it", async () => {
    const { toI18nextPluralEntries } = await import("../../src/output/i18next-plural");
    const ar = "{count, plural, =0 {لا ملفات} =1 {ملف واحد} one {ملف} =2 {ملفان} few {# ملفات} many {# ملفًا} other {# ملف}}";
    expect(toI18nextPluralEntries(ar, "ar")!.forms.two).toBe("ملفان");
    const src = "{count, plural, =1 {One file} other {# files}}";
    expect(validateTranslation("k", src, ar, "ar", "i18next", { quiet: true }).warnings.join(" ")).not.toMatch(/two/);
  });

  it("a finished app/[locale] with .DS_Store, a root layout + not-found and globals.css has no unmoved routes", async () => {
    const { routesOutsideLocale } = await import("../../src/setup/next-prefix");
    const d = mkdtempSync(join(tmpdir(), "transia-c4-moved-"));
    try {
      mkdirSync(join(d, "[locale]", "about"), { recursive: true });
      writeFileSync(join(d, "[locale]", "page.tsx"), "");
      writeFileSync(join(d, "[locale]", "about", "page.tsx"), "");
      for (const f of [".DS_Store", "layout.tsx", "not-found.tsx", "globals.css", "sitemap.ts", "favicon.ico"]) writeFileSync(join(d, f), "");
      mkdirSync(join(d, "api", "health"), { recursive: true });
      writeFileSync(join(d, "api", "health", "route.ts"), "");
      expect(routesOutsideLocale(d)).toBe(false);
      mkdirSync(join(d, "(marketing)", "pricing"), { recursive: true });
      writeFileSync(join(d, "(marketing)", "pricing", "page.tsx"), "");
      expect(routesOutsideLocale(d)).toBe(true);
    } finally {
      rmSync(d, { recursive: true, force: true });
    }
  });
});
