import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { resetCommand } from "../../src/commands/reset";
import { setupCommand, setupNextIntlPrefix } from "../../src/commands/setup";
import { safeWriteFile, undoLatest, backupPathFor } from "../../src/transform/safe-write";
import type { TransiaConfig } from "../../src/state/schema";

// R2b (audit BS-2, BS-6, BS-9, BA-7): destructive commands must only ever touch
// what Transia itself created, and say so when they decline.

const baseConfig = (outputPath = "locales", format: "next-intl" | "i18next" = "next-intl") => ({
  version: 2,
  sourceLocale: "en",
  targetLocales: ["es"],
  provider: { name: "gemini" },
  include: ["app/**/*.tsx"],
  exclude: [],
  output: { format, path: outputPath },
});

let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "transia-guards-"));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

describe("BS-9 reset --output deletes only Transia's locale files", () => {
  it("never deletes a source directory named as output.path", async () => {
    writeFileSync(join(root, "transia.config.json"), JSON.stringify(baseConfig("src")));
    mkdirSync(join(root, "src", "components"), { recursive: true });
    writeFileSync(join(root, "src", "components", "App.tsx"), "export const App = () => null;\n");
    writeFileSync(join(root, "src", "en.json"), "{}\n");
    writeFileSync(join(root, "src", "es.json"), "{}\n");

    await resetCommand(root, { confirm: true, output: true });

    expect(existsSync(join(root, "src", "components", "App.tsx"))).toBe(true);
    expect(existsSync(join(root, "src", "en.json"))).toBe(false);
    expect(existsSync(join(root, "src", "es.json"))).toBe(false);
  });

  it("removes the locale files and the then-empty dir, keeping unrelated files", async () => {
    writeFileSync(join(root, "transia.config.json"), JSON.stringify(baseConfig()));
    mkdirSync(join(root, "locales"), { recursive: true });
    writeFileSync(join(root, "locales", "en.json"), "{}\n");
    writeFileSync(join(root, "locales", "es.json"), "{}\n");
    await resetCommand(root, { confirm: true, output: true });
    expect(existsSync(join(root, "locales"))).toBe(false);

    mkdirSync(join(root, "locales"), { recursive: true });
    writeFileSync(join(root, "locales", "en.json"), "{}\n");
    writeFileSync(join(root, "locales", "README.md"), "hand-written\n");
    await resetCommand(root, { confirm: true, output: true });
    expect(existsSync(join(root, "locales", "en.json"))).toBe(false);
    expect(readFileSync(join(root, "locales", "README.md"), "utf-8")).toBe("hand-written\n");
  });

  it("handles the i18next layout (locales/<l>/translation.json)", async () => {
    writeFileSync(join(root, "transia.config.json"), JSON.stringify(baseConfig("locales", "i18next")));
    for (const l of ["en", "es"]) {
      mkdirSync(join(root, "locales", l), { recursive: true });
      writeFileSync(join(root, "locales", l, "translation.json"), "{}\n");
    }
    writeFileSync(join(root, "locales", "es", "glossary.json"), "{}\n");
    await resetCommand(root, { confirm: true, output: true });
    expect(existsSync(join(root, "locales", "en"))).toBe(false);
    expect(existsSync(join(root, "locales", "es", "translation.json"))).toBe(false);
    expect(existsSync(join(root, "locales", "es", "glossary.json"))).toBe(true);
  });
});

describe("BS-2 cookie setup removes only a pure next-intl middleware", () => {
  beforeEach(() => {
    writeFileSync(
      join(root, "package.json"),
      JSON.stringify({ dependencies: { next: "15.0.0", "next-intl": "3.0.0" } }),
    );
    writeFileSync(join(root, "transia.config.json"), JSON.stringify(baseConfig()));
    writeFileSync(join(root, "next.config.ts"), `const nextConfig = {};\nexport default nextConfig;\n`);
    mkdirSync(join(root, "app"), { recursive: true });
    writeFileSync(
      join(root, "app", "layout.tsx"),
      `export default function RootLayout({ children }: { children: React.ReactNode }) {\n  return (<html><body>{children}</body></html>);\n}\n`,
    );
  });

  it("keeps an auth middleware that merely contains 'createMiddleware' (Supabase)", async () => {
    const supabase = `import { createMiddlewareClient } from "@supabase/auth-helpers-nextjs";
import { NextResponse } from "next/server";
export async function middleware(req: any) {
  const res = NextResponse.next();
  await createMiddlewareClient({ req, res }).auth.getSession();
  return res;
}
`;
    writeFileSync(join(root, "middleware.ts"), supabase);
    await setupCommand(root, {});
    expect(readFileSync(join(root, "middleware.ts"), "utf-8")).toBe(supabase);
  });

  it("keeps a combined next-intl + auth middleware", async () => {
    const combined = `import createMiddleware from "next-intl/middleware";
import { clerkMiddleware } from "@clerk/nextjs/server";
const intl = createMiddleware({ locales: ["en"], defaultLocale: "en" });
export default clerkMiddleware((auth, req) => intl(req));
`;
    writeFileSync(join(root, "middleware.ts"), combined);
    await setupCommand(root, {});
    expect(readFileSync(join(root, "middleware.ts"), "utf-8")).toBe(combined);
  });

  it("still removes a pure next-intl prefix middleware (backed up)", async () => {
    writeFileSync(
      join(root, "middleware.ts"),
      `import createMiddleware from "next-intl/middleware";\nimport { routing } from "./i18n/routing";\nexport default createMiddleware(routing);\nexport const config = { matcher: ["/((?!api|_next).*)"] };\n`,
    );
    await setupCommand(root, {});
    expect(existsSync(join(root, "middleware.ts"))).toBe(false);
    expect(existsSync(join(root, ".transia-backup"))).toBe(true);
  });
});

describe("BS-6 failed --move rollback restores the tree exactly", () => {
  const git = (args: string[]) => execFileSync("git", args, { cwd: root, stdio: "pipe" });

  it("keeps a pre-existing [locale] route and git-ignored files under moved dirs", () => {
    writeFileSync(join(root, "package.json"), JSON.stringify({ dependencies: { next: "16.1.6", "next-intl": "4.0.0" } }));
    writeFileSync(join(root, "tsconfig.json"), JSON.stringify({ compilerOptions: { paths: { "@/*": ["./*"] } } }));
    writeFileSync(join(root, ".gitignore"), "*.local.md\n");
    mkdirSync(join(root, "app", "[locale]", "pricing"), { recursive: true });
    mkdirSync(join(root, "app", "about"), { recursive: true });
    writeFileSync(join(root, "app", "layout.tsx"), `export default function L({ children }: any) { return (<html lang="en"><body>{children}</body></html>); }`);
    writeFileSync(join(root, "app", "page.tsx"), `export default function P(){ return <h1>Hi</h1>; }`);
    writeFileSync(join(root, "app", "[locale]", "pricing", "page.tsx"), `export default function Pr(){ return <h1>Pricing</h1>; }`);
    writeFileSync(join(root, "app", "about", "page.tsx"), `export default function A(){ return <h1>About</h1>; }`);
    git(["init", "-q"]);
    git(["config", "user.email", "t@example.com"]);
    git(["config", "user.name", "t"]);
    git(["add", "-A"]);
    git(["commit", "-qm", "init"]);
    writeFileSync(join(root, "app", "about", "notes.local.md"), "my private notes\n"); // git-ignored

    const config = { ...baseConfig(), targetLocales: ["es"], routing: "prefix" } as unknown as TransiaConfig;
    expect(() => setupNextIntlPrefix(root, config, "npm", { move: true }, () => false)).toThrow(/rolled/i);

    expect(readFileSync(join(root, "app", "[locale]", "pricing", "page.tsx"), "utf-8")).toContain("Pricing");
    expect(readFileSync(join(root, "app", "about", "notes.local.md"), "utf-8")).toBe("my private notes\n");
    expect(existsSync(join(root, "app", "page.tsx"))).toBe(true);
    expect(execFileSync("git", ["status", "--porcelain"], { cwd: root }).toString()).toBe("");
  });
});

describe("BA-7 undo never clobbers later edits and walks back one apply at a time", () => {
  const file = () => join(root, "a.tsx");
  const apply = (set: string, next: string) =>
    safeWriteFile(file(), next, { backupPath: join(root, ".transia-backup", set, "a.tsx") });

  it("restores the latest apply, then the one before it, then nothing", () => {
    writeFileSync(file(), "export const v = 0;\n");
    apply("2026-01-01T00-00-00-000Z", "export const v = 1;\n");
    apply("2026-01-02T00-00-00-000Z", "export const v = 2;\n");

    expect(undoLatest(root).restored).toBe(1);
    expect(readFileSync(file(), "utf-8")).toBe("export const v = 1;\n");
    expect(undoLatest(root).restored).toBe(1);
    expect(readFileSync(file(), "utf-8")).toBe("export const v = 0;\n");
    expect(undoLatest(root).restored).toBe(0);
  });

  it("skips (and reports) a file edited since the apply instead of overwriting it", () => {
    writeFileSync(file(), "export const v = 0;\n");
    apply("2026-01-01T00-00-00-000Z", "export const v = 1;\n");
    writeFileSync(file(), "export const v = 1; // my later edit\n");

    const result = undoLatest(root);
    expect(result.restored).toBe(0);
    expect(result.skipped).toEqual(["a.tsx"]);
    expect(readFileSync(file(), "utf-8")).toBe("export const v = 1; // my later edit\n");
  });

  it("refuses a backup path for a file outside the project root", () => {
    const backupDir = join(root, ".transia-backup", "2026-01-01T00-00-00-000Z");
    expect(backupPathFor(root, backupDir, resolve(root, "..", "shared", "ui.tsx"))).toBeNull();
    expect(backupPathFor(root, backupDir, join(root, "app", "page.tsx"))).toBe(join(backupDir, "app", "page.tsx"));
  });
});
