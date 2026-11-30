import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parse } from "@babel/parser";
import { addNextIntlPlugin, wrapLayoutForNextIntl } from "../../src/setup/next-cookie";
import { localeLayoutTemplate, transformLayoutForPrefix } from "../../src/setup/next-prefix";
import { createDefaultConfig } from "../../src/state/schema";
import { detectDirs, gitignoreAdditions } from "../../src/commands/init";

// R5a (audit BS-3, E2-1, E2-8, BS-8).

describe("BS-3 next.config: CommonJS gets require(), not an ESM import", () => {
  it("module.exports config → require('next-intl/plugin') and still a valid script", () => {
    const src = `/** @type {import('next').NextConfig} */\nconst nextConfig = { reactStrictMode: true };\nmodule.exports = nextConfig;\n`;
    const r = addNextIntlPlugin(src);
    expect(r.changed).toBe(true);
    expect(r.output).toContain(`const createNextIntlPlugin = require("next-intl/plugin");`);
    expect(r.output).not.toMatch(/^import /m);
    expect(r.output).toContain("module.exports = withNextIntl(nextConfig);");
    expect(() => parse(r.output, { sourceType: "script" })).not.toThrow();
  });

  it("an ESM config still gets an import", () => {
    const r = addNextIntlPlugin(`const nextConfig = {};\nexport default nextConfig;\n`);
    expect(r.output).toContain(`import createNextIntlPlugin from "next-intl/plugin";`);
  });
});

describe("E2-8 RTL: <html> gets dir from the locale", () => {
  const RTL = /dir=\{\(\(\) => \{ try \{ return \["Arab"/;
  it("cookie-mode layout wrap adds dir, replacing a hard-coded one", () => {
    const out = wrapLayoutForNextIntl(
      `export default function RootLayout({ children }: { children: React.ReactNode }) {\n  return (\n    <html lang="en" dir="ltr">\n      <body>{children}</body>\n    </html>\n  );\n}\n`,
    );
    expect(out.output).toMatch(RTL);
    expect(out.output).not.toContain(`dir="ltr"`);
  });

  it("prefix-mode layout template and transform add dir", () => {
    expect(localeLayoutTemplate()).toMatch(RTL);
    const r = transformLayoutForPrefix(
      `export default function RootLayout({ children }: { children: React.ReactNode }) {\n  return (<html lang="en"><body>{children}</body></html>);\n}\n`,
      "../../i18n/routing",
    );
    expect(r.output).toMatch(RTL);
  });
});

describe("E2-1 init scans components/ and JavaScript JSX", () => {
  let root: string;
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "transia-init-"));
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  it("detects a root components/ dir next to app/", () => {
    mkdirSync(join(root, "app"));
    mkdirSync(join(root, "components"));
    expect(detectDirs(root)).toEqual(expect.arrayContaining(["app", "components"]));
  });

  it("the default include globs cover .js JSX files", () => {
    const cfg = createDefaultConfig({ detectedDirs: ["app", "components"] });
    expect(cfg.include).toEqual(["app/**/*.{tsx,jsx,js}", "components/**/*.{tsx,jsx,js}"]);
  });
});

describe("BS-8 the project API key in .env.local is always git-ignored", () => {
  it("adds .env.local when the key was written and nothing ignores it", () => {
    expect(gitignoreAdditions("node_modules\ndist\n", { wroteSecret: true })).toContain(".env.local");
    expect(gitignoreAdditions(null, { wroteSecret: true })).toContain(".env.local");
  });
  it("does not duplicate an existing ignore that already covers it", () => {
    for (const existing of [".env*.local\n", ".env*\n", "*.local\n", ".env.local\n"]) {
      expect(gitignoreAdditions(existing + ".transia-state.json\n.transia-state.json.bak\n", { wroteSecret: true })).toEqual([]);
    }
  });
});

describe("R5a review", () => {
  it("#1 dir comes from the locale's SCRIPT (ku-Arab/pa-Arab/ks → rtl, sd-Deva → ltr)", () => {
    const out = wrapLayoutForNextIntl(
      `export default function RootLayout({ children }: { children: React.ReactNode }) {\n  return (<html><body>{children}</body></html>);\n}\n`,
    ).output;
    const m = out.match(/dir=\{([\s\S]*?)\}>/);
    expect(m).not.toBeNull();
    // Evaluate the generated expression for a range of locales.
    const dirFor = new Function("locale", `return (${m![1]});`) as (l: string) => string;
    for (const l of ["ar", "he", "fa", "ur", "ku-Arab", "pa-Arab", "ks", "pnb", "ckb", "dv"]) expect(dirFor(l), l).toBe("rtl");
    for (const l of ["en", "de", "ja", "sd-Deva", "pa", "zh-Hant", "not a locale!!"]) expect(dirFor(l), l).toBe("ltr");
  });

  it("#2 a computed dir={…} is kept; only a hard-coded dir=\"…\" is replaced", () => {
    const out = wrapLayoutForNextIntl(
      `const direction = "ltr";\nexport default function RootLayout({ children }: { children: React.ReactNode }) {\n  return (<html dir={direction}><body>{children}</body></html>);\n}\n`,
    ).output;
    expect(out).toContain("dir={direction}");
    expect((out.match(/\bdir=/g) ?? []).length).toBe(1);
  });

  it("#3 a later !.env.local negation, or an indented pattern, does not count as covered", () => {
    expect(gitignoreAdditions(".env*\n!.env.local\n", { wroteSecret: true })).toContain(".env.local");
    expect(gitignoreAdditions("  .env.local\n", { wroteSecret: true })).toContain(".env.local");
  });
});
