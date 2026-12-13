import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parse } from "@babel/parser";
import { generateNextIntlWidget, injectWidget, widgetCommand } from "../../src/commands/widget";
import { wrapLayoutForNextIntl } from "../../src/setup/next-cookie";
import { localeLayoutTemplate } from "../../src/setup/next-prefix";

// R5b (audit BS-4 / BS-5): the documented setup → widget path must compile and work.

const parsesOk = (s: string) => {
  try {
    parse(s, { sourceType: "module", plugins: ["jsx", "typescript"] });
    return true;
  } catch {
    return false;
  }
};

describe("BS-4 the generated next-intl widget matches the routing mode", () => {
  it("cookie mode: switches by setting NEXT_LOCALE and refreshing (no @/i18n/routing)", () => {
    const src = generateNextIntlWidget(["en", "es"], undefined, { routing: "cookie" });
    expect(src).toContain(`from "next/navigation"`);
    expect(src).toContain("NEXT_LOCALE=");
    expect(src).toContain("router.refresh()");
    expect(src).not.toContain("@/i18n/routing");
    expect(parsesOk(src)).toBe(true);
  });

  it("prefix mode: uses setup's navigation module via a relative import", () => {
    const src = generateNextIntlWidget(["en", "es"], undefined, { routing: "prefix", navigationImport: "../i18n/navigation" });
    expect(src).toMatch(/import \{ useRouter, usePathname \} from "\.\.\/i18n\/navigation";/);
    expect(src).not.toContain("@/");
  });

  it("accepts real BCP-47 locales (zh-Hant, es-419, fil)", () => {
    expect(() => generateNextIntlWidget(["en", "zh-Hant", "es-419", "fil"], undefined, { routing: "cookie" })).not.toThrow();
  });
});

describe("BS-4/BS-5 injection is AST-based and lands in the right place", () => {
  const cookieLayout = wrapLayoutForNextIntl(
    `export default function RootLayout({ children }: { children: React.ReactNode }) {\n  return (\n    <html>\n      <body>{children}</body>\n    </html>\n  );\n}\n`,
  ).output;

  it("Next cookie layout: inside NextIntlClientProvider (useLocale needs its context)", () => {
    const r = injectWidget(cookieLayout, "../components/TransiaLanguageSwitcher", "nextjs");
    expect(r.injected).toBe(true);
    expect(r.output).toMatch(/<NextIntlClientProvider[^>]*>[\s\S]*<TransiaLanguageSwitcher \/>[\s\S]*<\/NextIntlClientProvider>/);
    expect(r.output).toContain(`import { TransiaLanguageSwitcher } from "../components/TransiaLanguageSwitcher";`);
    expect(parsesOk(r.output)).toBe(true);
  });

  it("Next prefix layout template: inside the provider too", () => {
    const r = injectWidget(localeLayoutTemplate(), "../../components/TransiaLanguageSwitcher", "nextjs");
    expect(r.injected).toBe(true);
    expect(r.output).toMatch(/<NextIntlClientProvider>[\s\S]*<TransiaLanguageSwitcher \/>[\s\S]*<\/NextIntlClientProvider>/);
  });

  it("a Next layout without NextIntlClientProvider is left unchanged (run setup first)", () => {
    const src = `export default function RootLayout({ children }: any) {\n  return (<html><body>{children}</body></html>);\n}\n`;
    const r = injectWidget(src, "../components/TransiaLanguageSwitcher", "nextjs");
    expect(r.injected).toBe(false);
    expect(r.output).toBe(src);
    expect(r.reason).toMatch(/setup/i);
  });

  it("React App: the widget becomes the last child of the returned root (valid JSX)", () => {
    const src = `import "./App.css";\nexport default function App() {\n  return (\n    <div className="app">\n      <h1>Hello</h1>\n    </div>\n  );\n}\n`;
    const r = injectWidget(src, "./components/TransiaLanguageSwitcher", "react");
    expect(r.injected).toBe(true);
    expect(r.output).toMatch(/<h1>Hello<\/h1>\s*<TransiaLanguageSwitcher \/>\s*<\/div>/);
    expect(parsesOk(r.output)).toBe(true);
  });

  it("is idempotent", () => {
    const once = injectWidget(cookieLayout, "../components/TransiaLanguageSwitcher", "nextjs").output;
    expect(injectWidget(once, "../components/TransiaLanguageSwitcher", "nextjs").injected).toBe(false);
  });
});

describe("widgetCommand end to end (transia-widget already installed)", () => {
  let root: string;
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "transia-widget-"));
    writeFileSync(
      join(root, "package.json"),
      JSON.stringify({ dependencies: { next: "15.0.0", "next-intl": "4.0.0", "transia-widget": "1.0.0" } }),
    );
    writeFileSync(
      join(root, "transia.config.json"),
      JSON.stringify({ version: 2, sourceLocale: "en", targetLocales: ["es"], provider: { name: "gemini" }, include: ["app/**/*.tsx"], exclude: [], output: { format: "next-intl", path: "locales" } }),
    );
    mkdirSync(join(root, "app"), { recursive: true });
    writeFileSync(join(root, "app", "layout.tsx"), cookieLayoutFor());
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));
  function cookieLayoutFor() {
    return wrapLayoutForNextIntl(
      `export default function RootLayout({ children }: { children: React.ReactNode }) {\n  return (\n    <html>\n      <body>{children}</body>\n    </html>\n  );\n}\n`,
    ).output;
  }

  it("TS project: writes components/TransiaLanguageSwitcher.tsx and injects with a relative import", async () => {
    writeFileSync(join(root, "tsconfig.json"), "{}");
    await widgetCommand(root, {});
    expect(existsSync(join(root, "components", "TransiaLanguageSwitcher.tsx"))).toBe(true);
    const layout = readFileSync(join(root, "app", "layout.tsx"), "utf-8");
    expect(layout).toContain(`from "../components/TransiaLanguageSwitcher"`);
    expect(parsesOk(layout)).toBe(true);
  });

  it("JavaScript project (no tsconfig, no TS files): writes a .jsx component", async () => {
    // A real JS app: .tsx files would make it a TypeScript project (Next writes
    // the tsconfig on first run) — same rule as setup (R11).
    rmSync(join(root, "app", "layout.tsx"));
    writeFileSync(
      join(root, "app", "layout.js"),
      `export default function RootLayout({ children }) {\n  return (\n    <html>\n      <body>{children}</body>\n    </html>\n  );\n}\n`,
    );
    await widgetCommand(root, {});
    expect(existsSync(join(root, "components", "TransiaLanguageSwitcher.jsx"))).toBe(true);
    expect(existsSync(join(root, "components", "TransiaLanguageSwitcher.tsx"))).toBe(false);
  });
});

describe("R5b review", () => {
  let root: string;
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "transia-widget2-"));
    writeFileSync(
      join(root, "package.json"),
      JSON.stringify({ dependencies: { next: "15.0.0", "next-intl": "4.0.0", "transia-widget": "1.0.0" } }),
    );
    writeFileSync(
      join(root, "transia.config.json"),
      JSON.stringify({ version: 2, sourceLocale: "en", targetLocales: ["es"], provider: { name: "gemini" }, include: ["app/**/*.tsx"], exclude: [], output: { format: "next-intl", path: "locales" } }),
    );
    writeFileSync(join(root, "tsconfig.json"), "{}");
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  it("#1 a project laid out by setup --seo gets the prefix widget even without routing in config", async () => {
    mkdirSync(join(root, "i18n"), { recursive: true });
    writeFileSync(join(root, "i18n", "navigation.ts"), "export {};\n");
    mkdirSync(join(root, "app", "[locale]"), { recursive: true });
    writeFileSync(join(root, "app", "[locale]", "layout.tsx"), localeLayoutTemplate());
    await widgetCommand(root, {});
    const comp = readFileSync(join(root, "components", "TransiaLanguageSwitcher.tsx"), "utf-8");
    expect(comp).toContain(`from "../i18n/navigation"`);
    expect(comp).not.toContain("NEXT_LOCALE");
    expect(comp).toMatch(/as \(typeof routing\.locales\)\[number\]/); // #3 typed locale for TS
  });

  it("#2 React: the widget goes into App's own final return, not a helper / early return / module map", () => {
    const src = `function Header() { return <header>Top</header>; }
const ITEMS = [1, 2].map((i) => { return <li key={i}>Row</li>; });
export default function App({ loading }: any) {
  if (loading) return <Spinner></Spinner>;
  return (
    <main>
      <Header />
    </main>
  );
}`;
    const r = injectWidget(src, "./components/TransiaLanguageSwitcher", "react");
    expect(r.injected).toBe(true);
    expect(r.output).toMatch(/<Header \/>\s*<TransiaLanguageSwitcher \/>\s*<\/main>/);
    expect(r.output).toContain("<header>Top</header>");
    expect(r.output).toContain("<Spinner></Spinner>");
  });

  it("#2 React: a <Routes> root is not injected into (React Router only allows <Route> children)", () => {
    const src = `export default function App() { return (<Routes><Route path="/" element={<Home />} /></Routes>); }`;
    expect(injectWidget(src, "./components/TransiaLanguageSwitcher", "react").injected).toBe(false);
  });

  it("minor: an existing import is reused (no duplicate binding)", () => {
    const layout = wrapLayoutForNextIntl(
      `import { TransiaLanguageSwitcher } from "../components/TransiaLanguageSwitcher";\nexport default function RootLayout({ children }: { children: React.ReactNode }) {\n  return (<html><body>{children}</body></html>);\n}\n`,
    ).output;
    const r = injectWidget(layout, "../components/TransiaLanguageSwitcher", "nextjs");
    expect(r.injected).toBe(true);
    expect((r.output.match(/import \{ TransiaLanguageSwitcher \}/g) ?? []).length).toBe(1);
    expect(parsesOk(r.output)).toBe(true);
  });

  it("minor: a component left by the old broken generator is regenerated", async () => {
    mkdirSync(join(root, "components"), { recursive: true });
    writeFileSync(join(root, "components", "TransiaLanguageSwitcher.tsx"), `import { useRouter } from "@/i18n/routing";\n`);
    mkdirSync(join(root, "app"), { recursive: true });
    writeFileSync(join(root, "app", "layout.tsx"), `export default function RootLayout({ children }: any) { return <html><body>{children}</body></html>; }\n`);
    await widgetCommand(root, {});
    expect(readFileSync(join(root, "components", "TransiaLanguageSwitcher.tsx"), "utf-8")).not.toContain("@/i18n/routing");
  });

  it("minor: a publicKey with quotes still yields valid code", () => {
    expect(parsesOk(generateNextIntlWidget(["en"], `pk_"weird\\key`, { routing: "cookie" }))).toBe(true);
  });
});

describe("R5b review — setup --seo persists routing: prefix", () => {
  it("writes routing: \"prefix\" into transia.config.json (other keys untouched)", async () => {
    const { setupCommand } = await import("../../src/commands/setup");
    const r = mkdtempSync(join(tmpdir(), "transia-seo-"));
    try {
      writeFileSync(join(r, "package.json"), JSON.stringify({ dependencies: { next: "15.0.0", "next-intl": "4.0.0" } }));
      const cfg = { version: 2, sourceLocale: "en", targetLocales: ["es"], provider: { name: "gemini" }, include: ["app/**/*.tsx"], exclude: [], output: { format: "next-intl", path: "locales" } };
      writeFileSync(join(r, "transia.config.json"), JSON.stringify(cfg, null, 2));
      mkdirSync(join(r, "app"), { recursive: true });
      writeFileSync(join(r, "app", "layout.tsx"), `export default function RootLayout({ children }: any) { return (<html><body>{children}</body></html>); }\n`);
      await setupCommand(r, { seo: true });
      const after = JSON.parse(readFileSync(join(r, "transia.config.json"), "utf-8"));
      expect(after.routing).toBe("prefix");
      expect(after.provider).toEqual(cfg.provider);
    } finally {
      rmSync(r, { recursive: true, force: true });
    }
  });
});
