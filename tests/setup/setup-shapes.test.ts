import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync, readdirSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parse } from "@babel/parser";
import { setupCommand, setupNextIntlPrefix } from "../../src/commands/setup";
import { widgetCommand } from "../../src/commands/widget";
import { detectPackageManager } from "../../src/utils/package-manager";
import type { TransiaConfig } from "../../src/state/schema";

// R11 (audit cycle 3: C3-3, C3-4, C3-5, C3-10, C3-11, E3-2): setup and the
// widget must produce a project that builds in more real shapes — JavaScript
// Next apps, i18next apps with any locale tag, locales added later, monorepos.

const parsesAsJs = (src: string) => parse(src, { sourceType: "module", plugins: ["jsx"] }); // NO typescript plugin
const parsesAsTs = (src: string) => parse(src, { sourceType: "module", plugins: ["jsx", "typescript"] });

let roots: string[] = [];
let out: string[] = [];
const mk = (prefix: string) => {
  const r = mkdtempSync(join(tmpdir(), `transia-r11-${prefix}-`));
  roots.push(r);
  return r;
};
const write = (root: string, rel: string, content: string) => {
  mkdirSync(join(root, rel, ".."), { recursive: true });
  writeFileSync(join(root, rel), content);
};
const config = (over: Partial<Record<string, unknown>> = {}) => ({
  version: 2,
  sourceLocale: "en",
  targetLocales: ["es"],
  provider: { name: "gemini" },
  include: ["app/**/*.{tsx,jsx,js}"],
  exclude: [],
  output: { format: "next-intl", path: "locales" },
  ...over,
});
const git = (dir: string, args: string[]) => execFileSync("git", args, { cwd: dir, stdio: "pipe" });

beforeEach(() => {
  out = [];
  vi.spyOn(console, "log").mockImplementation((...a) => void out.push(a.join(" ")));
  vi.spyOn(process.stdout, "write").mockImplementation((c: any) => (out.push(String(c)), true));
  vi.spyOn(process.stderr, "write").mockImplementation((c: any) => (out.push(String(c)), true));
});
afterEach(() => {
  vi.restoreAllMocks();
  for (const r of roots) rmSync(r, { recursive: true, force: true });
  roots = [];
});

/** A create-next-app --js project: no tsconfig, app/layout.js, next.config.mjs. */
function jsNextApp(over: Record<string, unknown> = {}) {
  const root = mk("js");
  write(root, "package.json", JSON.stringify({ dependencies: { next: "15.0.0", "next-intl": "4.0.0", "transia-widget": "0.1.0" } }));
  write(root, "transia.config.json", JSON.stringify(config(over)));
  write(root, "next.config.mjs", `/** @type {import('next').NextConfig} */\nconst nextConfig = {};\nexport default nextConfig;\n`);
  write(root, "app/layout.js", `export default function RootLayout({ children }) {\n  return (\n    <html lang="en">\n      <body>{children}</body>\n    </html>\n  );\n}\n`);
  write(root, "app/page.js", `export default function Page() { return <h1>Hello</h1>; }\n`);
  return root;
}

describe("C3-4 — JavaScript Next.js projects get JavaScript files", () => {
  it("cookie mode: i18n/*.js with no TypeScript syntax; the plugin points at request.js", async () => {
    const root = jsNextApp();
    await setupCommand(root, {});
    const i18n = readdirSync(join(root, "i18n"));
    expect(i18n.sort()).toEqual(["locales.js", "request.js"]);
    for (const f of i18n) expect(() => parsesAsJs(readFileSync(join(root, "i18n", f), "utf8")), f).not.toThrow();
    expect(readFileSync(join(root, "next.config.mjs"), "utf8")).toContain(`createNextIntlPlugin("./i18n/request.js")`);
    expect(() => parsesAsJs(readFileSync(join(root, "app", "layout.js"), "utf8"))).not.toThrow();
  });

  it("--seo (guided): .js modules, and the existing layout.js is the one to move (no second layout.tsx)", () => {
    const root = jsNextApp({ routing: "prefix" });
    const r = setupNextIntlPrefix(root, config({ routing: "prefix" }) as unknown as TransiaConfig, "npm", { seo: true });
    expect(existsSync(join(root, "app", "[locale]", "layout.tsx"))).toBe(false);
    expect(existsSync(join(root, "app", "[locale]", "layout.js"))).toBe(false);
    expect(r.skipped.join("\n")).toMatch(/layout\.js/);
    for (const f of ["i18n/routing.js", "i18n/navigation.js", "i18n/request.js"]) {
      expect(existsSync(join(root, f)), f).toBe(true);
      expect(() => parsesAsJs(readFileSync(join(root, f), "utf8")), f).not.toThrow();
    }
    // Routes aren't moved yet: the middleware would 404 them, so it comes after
    // the move (follow-ups review) — and then as .js.
    expect(existsSync(join(root, "middleware.js"))).toBe(false);
    expect(r.skipped.join("\n")).toMatch(/middleware\.js not written yet/);
  });

  it("--seo --move: layout.js is moved AND adapted (no template layout.tsx beside it)", () => {
    const root = jsNextApp({ routing: "prefix" });
    git(root, ["init", "-q"]);
    git(root, ["config", "user.email", "t@example.test"]);
    git(root, ["config", "user.name", "t"]);
    git(root, ["add", "-A"]);
    git(root, ["commit", "-qm", "init"]);
    setupNextIntlPrefix(root, config({ routing: "prefix" }) as unknown as TransiaConfig, "npm", { seo: true, move: true }, () => true);
    const moved = readFileSync(join(root, "app", "[locale]", "layout.js"), "utf8");
    expect(moved).toContain("NextIntlClientProvider");
    expect(() => parsesAsJs(moved)).not.toThrow();
    expect(existsSync(join(root, "app", "[locale]", "layout.tsx"))).toBe(false);
  });
});

describe("C3-3 — i18next i18n config builds for any locale tag and location", () => {
  function reactApp(withSrc: boolean, ts: boolean) {
    const root = mk("react");
    write(root, "package.json", JSON.stringify({ dependencies: { react: "19.0.0", i18next: "24", "react-i18next": "15", "i18next-browser-languagedetector": "8" } }));
    write(root, "transia.config.json", JSON.stringify(config({ targetLocales: ["zh-Hant-TW", "es-419"], output: { format: "i18next", path: "locales" } })));
    if (ts) write(root, "tsconfig.json", "{}");
    if (withSrc) write(root, `src/main.${ts ? "tsx" : "jsx"}`, `import React from "react";\n`);
    return root;
  }

  it("multi-hyphen tags become valid identifiers; imports resolve from where i18n.ts is written (no src/)", async () => {
    const root = reactApp(false, true);
    await setupCommand(root, {});
    const src = readFileSync(join(root, "i18n.ts"), "utf8");
    expect(() => parsesAsTs(src)).not.toThrow();
    const imports = [...src.matchAll(/from "(\.[^"]+translation\.json)"/g)].map((m) => m[1]);
    expect(imports.length).toBe(3);
    for (const p of imports) expect(existsSync(join(root, p)), p).toBe(true);
  });

  it("with src/: written in src/ and imports one level up; a JS app gets i18n.js", async () => {
    const root = reactApp(true, false);
    await setupCommand(root, {});
    const src = readFileSync(join(root, "src", "i18n.js"), "utf8");
    expect(() => parsesAsJs(src)).not.toThrow();
    for (const m of src.matchAll(/from "(\.[^"]+translation\.json)"/g)) {
      expect(existsSync(join(root, "src", m[1])), m[1]).toBe(true);
    }
  });
});

describe("C3-5 — the i18next widget type-checks (changeLanguage returns a TFunction promise)", () => {
  it("the callback returns nothing", async () => {
    const root = mk("i18nw");
    write(root, "package.json", JSON.stringify({ dependencies: { react: "19.0.0", i18next: "24", "react-i18next": "15", "transia-widget": "0.1.0" } }));
    write(root, "transia.config.json", JSON.stringify(config({ output: { format: "i18next", path: "locales" } })));
    write(root, "tsconfig.json", "{}");
    write(root, "src/App.tsx", `export default function App() {\n  return <main>Hi</main>;\n}\n`);
    await widgetCommand(root, {});
    const widget = readFileSync(join(root, "src", "components", "TransiaLanguageSwitcher.tsx"), "utf8");
    expect(widget).toContain("void i18n.changeLanguage(lng)");
    expect(widget).not.toMatch(/=> i18n\.changeLanguage\(lng\)/);
  });
});

describe("C3-10 — locales added after setup are wired in (customisations kept)", () => {
  it("cookie mode: re-running setup updates i18n/locales.ts in place", async () => {
    const root = jsNextApp();
    write(root, "tsconfig.json", "{}");
    await setupCommand(root, {});
    const path = join(root, "i18n", "locales.ts");
    writeFileSync(path, "// my note\n" + readFileSync(path, "utf8"));
    write(root, "transia.config.json", JSON.stringify(config({ targetLocales: ["es", "fr"] })));
    await setupCommand(root, {});
    const after = readFileSync(path, "utf8");
    expect(after).toContain("// my note");
    expect(after).toMatch(/\["en", "es", "fr"\]/);
  });

  it("prefix mode: re-running setup --seo updates i18n/routing.ts in place", () => {
    const root = jsNextApp({ routing: "prefix" });
    write(root, "tsconfig.json", "{}");
    setupNextIntlPrefix(root, config({ routing: "prefix" }) as unknown as TransiaConfig, "npm", { seo: true });
    setupNextIntlPrefix(root, config({ routing: "prefix", targetLocales: ["es", "fr"] }) as unknown as TransiaConfig, "npm", { seo: true });
    expect(readFileSync(join(root, "i18n", "routing.ts"), "utf8")).toMatch(/locales: \["en", "es", "fr"\]/);
  });

  it("re-running widget updates the switcher's locale list, keeping edits", async () => {
    const root = jsNextApp();
    write(root, "tsconfig.json", "{}");
    await setupCommand(root, {});
    await widgetCommand(root, {});
    const w = join(root, "components", "TransiaLanguageSwitcher.tsx");
    writeFileSync(w, readFileSync(w, "utf8").replace("export function", "// styled by me\nexport function"));
    write(root, "transia.config.json", JSON.stringify(config({ targetLocales: ["es", "fr"] })));
    await widgetCommand(root, {});
    const after = readFileSync(w, "utf8");
    expect(after).toContain("// styled by me");
    expect(after).toMatch(/\["en", "es", "fr"\]/);
  });
});

describe("C3-11 — package manager in monorepos", () => {
  it("walks up to the workspace root's lockfile", () => {
    const root = mk("mono");
    write(root, ".git/HEAD", "ref: refs/heads/main\n");
    write(root, "pnpm-lock.yaml", "lockfileVersion: 9\n");
    write(root, "apps/web/package.json", "{}");
    expect(detectPackageManager(join(root, "apps", "web"))).toBe("pnpm");
  });
  it("honours package.json packageManager (nearest first)", () => {
    const root = mk("pm");
    write(root, ".git/HEAD", "ref: refs/heads/main\n");
    write(root, "package.json", JSON.stringify({ packageManager: "yarn@4.1.0" }));
    write(root, "apps/web/package.json", "{}");
    expect(detectPackageManager(join(root, "apps", "web"))).toBe("yarn");
  });
  it("bun lockfiles → bun; nothing → npm", () => {
    const b = mk("bun");
    write(b, "bun.lock", "");
    expect(detectPackageManager(b)).toBe("bun");
    expect(detectPackageManager(mk("none"))).toBe("npm");
  });
});

describe("E3-2 — next steps match the routing mode", () => {
  it("--seo doesn't tell the user the switcher sets a cookie", async () => {
    const root = jsNextApp({ routing: "prefix" });
    write(root, "tsconfig.json", "{}");
    await setupCommand(root, { seo: true });
    const text = out.join("\n");
    expect(text).not.toMatch(/NEXT_LOCALE/);
  });
});

describe("R11 — every configured locale has a catalog after setup (prefix mode prerenders /es)", () => {
  it("prefix: missing target catalogs are created empty; existing ones untouched", () => {
    const root = jsNextApp({ routing: "prefix", targetLocales: ["es", "fr"] });
    write(root, "locales/fr.json", `{"kept":"oui"}\n`);
    setupNextIntlPrefix(root, config({ routing: "prefix", targetLocales: ["es", "fr"] }) as unknown as TransiaConfig, "npm", { seo: true });
    expect(JSON.parse(readFileSync(join(root, "locales", "es.json"), "utf8"))).toEqual({});
    expect(JSON.parse(readFileSync(join(root, "locales", "fr.json"), "utf8"))).toEqual({ kept: "oui" });
  });

  it("cookie: the same", async () => {
    const root = jsNextApp();
    await setupCommand(root, {});
    expect(existsSync(join(root, "locales", "es.json"))).toBe(true);
  });
});

describe("R11 review — locale sync only ever ADDS (brownfield apps keep their locales)", () => {
  it("#1 an existing routing.ts keeps its own locales, order and formatting; missing ones are appended; a backup is kept", () => {
    const root = jsNextApp({ routing: "prefix" });
    write(root, "tsconfig.json", "{}");
    write(root, "i18n/routing.ts", `import { defineRouting } from "next-intl/routing";\n\nexport const routing = defineRouting({\n  locales: [\n    'en',\n    'de', // German (beta)\n  ],\n  defaultLocale: 'en',\n});\n`);
    const r = setupNextIntlPrefix(root, config({ routing: "prefix" }) as unknown as TransiaConfig, "npm", { seo: true });
    const after = readFileSync(join(root, "i18n", "routing.ts"), "utf8");
    expect(after).toContain("'de', // German (beta)");
    expect(after).toMatch(/'de', \/\/ German \(beta\)\n\s*'es',?\n\s*\]/);
    expect(existsSync(join(root, ".transia-backup"))).toBe(true);
    expect(r.skipped.join("\n")).toMatch(/\bde\b/); // extra locale reported, not removed
  });

  it("#4 the same set in a different order is left alone", async () => {
    const root = jsNextApp();
    write(root, "tsconfig.json", "{}");
    write(root, "i18n/locales.ts", `export const locales: string[] = ["es", "en"];\nexport const defaultLocale = "en";\n`);
    await setupCommand(root, {});
    expect(readFileSync(join(root, "i18n", "locales.ts"), "utf8")).toContain(`["es", "en"]`);
  });

  it("#2 a mode switch syncs whichever locale files exist (no warning that never clears)", () => {
    const root = jsNextApp({ routing: "prefix", targetLocales: ["es", "fr"] });
    write(root, "tsconfig.json", "{}");
    write(root, "i18n/locales.ts", `export const locales: string[] = ["en", "es"];\nexport const defaultLocale = "en";\n`);
    setupNextIntlPrefix(root, config({ routing: "prefix", targetLocales: ["es", "fr"] }) as unknown as TransiaConfig, "npm", { seo: true });
    expect(readFileSync(join(root, "i18n", "locales.ts"), "utf8")).toMatch(/"fr"/);
  });

  it("#3 a routing file that imports its locales isn't reported as unfixable", () => {
    const root = jsNextApp({ routing: "prefix" });
    write(root, "tsconfig.json", "{}");
    write(root, "i18n/locales.ts", `export const locales: string[] = ["en"];\nexport const defaultLocale = "en";\n`);
    write(root, "i18n/routing.ts", `import { defineRouting } from "next-intl/routing";\nimport { locales, defaultLocale } from "./locales";\nexport const routing = defineRouting({ locales, defaultLocale });\n`);
    const r = setupNextIntlPrefix(root, config({ routing: "prefix" }) as unknown as TransiaConfig, "npm", { seo: true });
    expect(r.skipped.join("\n")).not.toMatch(/couldn't find its locales list/);
    expect(readFileSync(join(root, "i18n", "locales.ts"), "utf8")).toMatch(/"es"/);
  });
});

describe("R11 review — minors", () => {
  it("#5 an i18next config that loads catalogs dynamically isn't told to add static imports", async () => {
    const root = mk("dyn");
    write(root, "package.json", JSON.stringify({ dependencies: { react: "19.0.0", i18next: "24", "react-i18next": "15", "i18next-browser-languagedetector": "8" } }));
    write(root, "transia.config.json", JSON.stringify(config({ output: { format: "i18next", path: "locales" } })));
    write(root, "i18n.js", "import i18n from 'i18next';\nimport resourcesToBackend from 'i18next-resources-to-backend';\ni18n.use(resourcesToBackend((l) => import(`./locales/${l}/translation.json`)));\n");
    await setupCommand(root, {});
    expect(out.join("\n")).not.toMatch(/doesn't load/);
  });

  it("#7 the package-manager walk-up stops at the git root (a stray lockfile above it is ignored)", () => {
    const outer = mk("outer");
    write(outer, "yarn.lock", "");
    write(outer, "repo/.git/HEAD", "ref: refs/heads/main\n");
    write(outer, "repo/apps/web/package.json", "{}");
    expect(detectPackageManager(join(outer, "repo", "apps", "web"))).toBe("npm");
  });

  it("#9 a JavaScript CRA entry (src/index.js) gets the i18n import", async () => {
    const root = mk("cra");
    write(root, "package.json", JSON.stringify({ dependencies: { react: "19.0.0", i18next: "24", "react-i18next": "15", "i18next-browser-languagedetector": "8" } }));
    write(root, "transia.config.json", JSON.stringify(config({ output: { format: "i18next", path: "locales" } })));
    write(root, "src/index.js", `import React from "react";\n`);
    await setupCommand(root, {});
    expect(readFileSync(join(root, "src", "index.js"), "utf8")).toMatch(/import "\.\/i18n";/);
  });
});

describe("R11 follow-up — locale sync nits", () => {
  it("keeps CRLF line endings when appending lines", async () => {
    const { syncLocaleArray } = await import("../../src/setup/locale-sync");
    const src = "export const locales = [\r\n  \"en\",\r\n  \"es\",\r\n];\r\n";
    const r = syncLocaleArray(src, ["en", "es", "fr"])!;
    expect(r.output).toBe("export const locales = [\r\n  \"en\",\r\n  \"es\",\r\n  \"fr\",\r\n];\r\n");
  });

  it("a routing file importing locales from another path isn't reported as unfixable", () => {
    const root = jsNextApp({ routing: "prefix" });
    write(root, "tsconfig.json", "{}");
    write(root, "i18n/locales.ts", `export const locales: string[] = ["en"];\nexport const defaultLocale = "en";\n`);
    write(root, "i18n/routing.ts", `import { defineRouting } from "next-intl/routing";\nimport { locales } from "@/i18n/locales";\nexport const routing = defineRouting({ locales, defaultLocale: "en" });\n`);
    const r = setupNextIntlPrefix(root, config({ routing: "prefix" }) as unknown as TransiaConfig, "npm", { seo: true });
    expect(r.skipped.join("\n")).not.toMatch(/couldn't find its locales list/);
  });
});
