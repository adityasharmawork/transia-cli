import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync, symlinkSync } from "node:fs";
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
    safeWriteFile(file(), next, { backupPath: join(root, ".transia-backup", "apply", set, "a.tsx") });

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
    const backupDir = join(root, ".transia-backup", "apply", "2026-01-01T00-00-00-000Z");
    expect(backupPathFor(root, backupDir, resolve(root, "..", "shared", "ui.tsx"))).toBeNull();
    expect(backupPathFor(root, backupDir, join(root, "app", "page.tsx"))).toBe(join(backupDir, "app", "page.tsx"));
  });
});

describe("R2b review — undo only ever reverses apply sets", () => {
  const applySet = (set: string, rel: string, before: string, after: string) => {
    const abs = join(root, rel);
    mkdirSync(resolve(abs, ".."), { recursive: true });
    writeFileSync(abs, before);
    safeWriteFile(abs, after, { backupPath: join(root, ".transia-backup", "apply", set, rel) });
  };

  it("never restores setup's backup sets or the next-config backup", () => {
    // Backups setup writes (a timestamp set + next-config/), which must stay out of undo.
    mkdirSync(join(root, ".transia-backup", "2026-01-01T00-00-00-000Z"), { recursive: true });
    writeFileSync(join(root, ".transia-backup", "2026-01-01T00-00-00-000Z", "middleware.ts"), "stale prefix middleware\n");
    mkdirSync(join(root, ".transia-backup", "next-config"), { recursive: true });
    writeFileSync(join(root, ".transia-backup", "next-config", "next.config.ts"), "export default {};\n");
    writeFileSync(join(root, "next.config.ts"), "export default withNextIntl({});\n");
    applySet("2026-01-02T00-00-00-000Z", "app/page.tsx", "v = 0\n", "v = 1\n");

    expect(undoLatest(root).restored).toBe(1);
    expect(readFileSync(join(root, "app", "page.tsx"), "utf-8")).toBe("v = 0\n");
    expect(undoLatest(root).restored).toBe(0); // nothing else is an apply set
    expect(existsSync(join(root, "middleware.ts"))).toBe(false);
    expect(readFileSync(join(root, "next.config.ts"), "utf-8")).toBe("export default withNextIntl({});\n");
  });

  it("undoes an explicit set (the type-check gate's own run), not just the newest", () => {
    applySet("2026-01-01T00-00-00-000Z", "a.tsx", "a0\n", "a1\n");
    applySet("2026-01-02T00-00-00-000Z", "b.tsx", "b0\n", "b1\n");
    const set = join(root, ".transia-backup", "apply", "2026-01-01T00-00-00-000Z");
    expect(undoLatest(root, set).restored).toBe(1);
    expect(readFileSync(join(root, "a.tsx"), "utf-8")).toBe("a0\n");
    expect(readFileSync(join(root, "b.tsx"), "utf-8")).toBe("b1\n");
  });

  it("archiving a set whose name was already archived does not crash", () => {
    applySet("2026-01-01T00-00-00-000Z", "a.tsx", "a0\n", "a1\n");
    undoLatest(root);
    applySet("2026-01-01T00-00-00-000Z", "a.tsx", "a0\n", "a1\n");
    expect(() => undoLatest(root)).not.toThrow();
  });

  it("does not resurrect a file deleted after the apply", () => {
    applySet("2026-01-01T00-00-00-000Z", "gone.tsx", "g0\n", "g1\n");
    rmSync(join(root, "gone.tsx"));
    const r = undoLatest(root);
    expect(r.restored).toBe(0);
    expect(r.skipped).toEqual(["gone.tsx"]);
    expect(existsSync(join(root, "gone.tsx"))).toBe(false);
  });
});

describe("R2b review — middleware purity is strict both ways", () => {
  beforeEach(() => {
    writeFileSync(join(root, "package.json"), JSON.stringify({ dependencies: { next: "15.0.0", "next-intl": "3.0.0" } }));
    writeFileSync(join(root, "transia.config.json"), JSON.stringify(baseConfig()));
    writeFileSync(join(root, "next.config.ts"), `const nextConfig = {};\nexport default nextConfig;\n`);
    mkdirSync(join(root, "app"), { recursive: true });
    writeFileSync(join(root, "app", "layout.tsx"), `export default function RootLayout({ children }: { children: React.ReactNode }) {\n  return (<html><body>{children}</body></html>);\n}\n`);
  });

  it("keeps a middleware whose default export wraps next-intl with custom logic", async () => {
    const custom = `import createMiddleware from "next-intl/middleware";
import { NextResponse } from "next/server";
import { routing, chain } from "./i18n/routing";
export default chain(createMiddleware(routing), (req: any) => { if (!req.cookies.get("session")) return NextResponse.redirect(new URL("/login", req.url)); });
`;
    writeFileSync(join(root, "middleware.ts"), custom);
    await setupCommand(root, {});
    expect(readFileSync(join(root, "middleware.ts"), "utf-8")).toBe(custom);
  });

  it("keeps a middleware whose config runs code", async () => {
    const iife = `import createMiddleware from "next-intl/middleware";
import { routing } from "./i18n/routing";
export default createMiddleware(routing);
export const config = (() => { audit(); return { matcher: ["/"] }; })();
`;
    writeFileSync(join(root, "middleware.ts"), iife);
    await setupCommand(root, {});
    expect(readFileSync(join(root, "middleware.ts"), "utf-8")).toBe(iife);
  });

  it("removes `const m = createMiddleware(routing); export default m` with a .ts routing import", async () => {
    writeFileSync(
      join(root, "middleware.ts"),
      `import createMiddleware from "next-intl/middleware";\nimport { routing } from "./i18n/routing.ts";\nconst m = createMiddleware(routing);\nexport default m;\n`,
    );
    await setupCommand(root, {});
    expect(existsSync(join(root, "middleware.ts"))).toBe(false);
  });

  it("removes a pure next-intl middleware.js and the proxy.ts that setup --seo writes", async () => {
    const pure = `import createMiddleware from "next-intl/middleware";\nimport { routing } from "./i18n/routing";\nexport default createMiddleware(routing);\nexport const config = { matcher: ["/((?!api|_next).*)"] };\n`;
    writeFileSync(join(root, "middleware.js"), pure);
    writeFileSync(join(root, "proxy.ts"), pure);
    await setupCommand(root, {});
    expect(existsSync(join(root, "middleware.js"))).toBe(false);
    expect(existsSync(join(root, "proxy.ts"))).toBe(false);
  });
});

describe("R2b review — reset --output edge cases", () => {
  it("refuses a symlinked output dir (never deletes outside the project)", async () => {
    const outside = mkdtempSync(join(tmpdir(), "transia-outside-"));
    try {
      writeFileSync(join(outside, "en.json"), "{}\n");
      symlinkSync(outside, join(root, "locales"));
      writeFileSync(join(root, "transia.config.json"), JSON.stringify(baseConfig()));
      await expect(resetCommand(root, { confirm: true, output: true })).rejects.toThrow(/symlink|directory/i);
      expect(existsSync(join(outside, "en.json"))).toBe(true);
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });

  it("refuses a file output.path before deleting anything (state survives)", async () => {
    writeFileSync(join(root, "transia.config.json"), JSON.stringify(baseConfig("messages.json")));
    writeFileSync(join(root, "messages.json"), "{}\n");
    writeFileSync(join(root, ".transia-state.json"), "{}\n");
    await expect(resetCommand(root, { confirm: true, output: true })).rejects.toThrow(/Refusing/);
    expect(existsSync(join(root, "messages.json"))).toBe(true);
    expect(existsSync(join(root, ".transia-state.json"))).toBe(true);
  });

  it("refuses when a PARENT segment of output.path is a symlink out of the project", async () => {
    const outside = mkdtempSync(join(tmpdir(), "transia-outside2-"));
    try {
      mkdirSync(join(outside, "messages"));
      writeFileSync(join(outside, "messages", "en.json"), "{}\n");
      symlinkSync(outside, join(root, "shared"));
      writeFileSync(join(root, "transia.config.json"), JSON.stringify(baseConfig("shared/messages")));
      await expect(resetCommand(root, { confirm: true, output: true })).rejects.toThrow(/Refusing/);
      expect(existsSync(join(outside, "messages", "en.json"))).toBe(true);
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });
});

describe("R2b review — --move refuses when a target already exists", () => {
  it("aborts before moving anything if app/[locale]/<name> exists", () => {
    const git = (args: string[]) => execFileSync("git", args, { cwd: root, stdio: "pipe" });
    writeFileSync(join(root, "package.json"), JSON.stringify({ dependencies: { next: "16.1.6", "next-intl": "4.0.0" } }));
    writeFileSync(join(root, "tsconfig.json"), JSON.stringify({ compilerOptions: { paths: { "@/*": ["./*"] } } }));
    mkdirSync(join(root, "app", "[locale]", "about"), { recursive: true });
    mkdirSync(join(root, "app", "about"), { recursive: true });
    writeFileSync(join(root, "app", "layout.tsx"), `export default function L({ children }: any) { return (<html lang="en"><body>{children}</body></html>); }`);
    writeFileSync(join(root, "app", "about", "page.tsx"), `export default function A(){ return <h1>About</h1>; }`);
    writeFileSync(join(root, "app", "[locale]", "about", "page.tsx"), `export default function A2(){ return <h1>About 2</h1>; }`);
    git(["init", "-q"]);
    git(["config", "user.email", "t@example.com"]);
    git(["config", "user.name", "t"]);
    git(["add", "-A"]);
    git(["commit", "-qm", "init"]);
    const config = { ...baseConfig(), routing: "prefix" } as unknown as TransiaConfig;
    expect(() => setupNextIntlPrefix(root, config, "npm", { move: true }, () => true)).toThrow(/already exists/i);
    expect(existsSync(join(root, "app", "about", "page.tsx"))).toBe(true);
    expect(existsSync(join(root, "app", "[locale]", "about", "about"))).toBe(false);
  });
});

describe("R2b re-review — setup never breaks an SEO-mode project", () => {
  it("cookie-mode setup keeps proxy.ts/middleware.ts when app/[locale] exists", async () => {
    writeFileSync(join(root, "package.json"), JSON.stringify({ dependencies: { next: "16.1.6", "next-intl": "4.0.0" } }));
    writeFileSync(join(root, "transia.config.json"), JSON.stringify(baseConfig()));
    writeFileSync(join(root, "next.config.ts"), `const nextConfig = {};\nexport default nextConfig;\n`);
    mkdirSync(join(root, "app", "[locale]"), { recursive: true });
    writeFileSync(join(root, "app", "[locale]", "layout.tsx"), `export default function L({ children }: any) { return (<html><body>{children}</body></html>); }`);
    const proxy = `import createMiddleware from "next-intl/middleware";\nimport { routing } from "./i18n/routing";\nexport default createMiddleware(routing);\n`;
    writeFileSync(join(root, "proxy.ts"), proxy);
    await setupCommand(root, {});
    expect(readFileSync(join(root, "proxy.ts"), "utf-8")).toBe(proxy);
  });

  it("keeps a middleware with a side-effect import (e.g. env validation)", async () => {
    writeFileSync(join(root, "package.json"), JSON.stringify({ dependencies: { next: "15.0.0", "next-intl": "3.0.0" } }));
    writeFileSync(join(root, "transia.config.json"), JSON.stringify(baseConfig()));
    writeFileSync(join(root, "next.config.ts"), `const nextConfig = {};\nexport default nextConfig;\n`);
    mkdirSync(join(root, "app"), { recursive: true });
    writeFileSync(join(root, "app", "layout.tsx"), `export default function RootLayout({ children }: any) {\n  return (<html><body>{children}</body></html>);\n}\n`);
    const mw = `import "@/lib/config";\nimport createMiddleware from "next-intl/middleware";\nimport { routing } from "./i18n/routing";\nexport default createMiddleware(routing);\n`;
    writeFileSync(join(root, "middleware.ts"), mw);
    await setupCommand(root, {});
    expect(readFileSync(join(root, "middleware.ts"), "utf-8")).toBe(mw);
  });
});

describe("R2b re-review — --move collision leaves the tree untouched", () => {
  it("refuses before writing any scaffold", () => {
    const git = (args: string[]) => execFileSync("git", args, { cwd: root, stdio: "pipe" });
    writeFileSync(join(root, "package.json"), JSON.stringify({ dependencies: { next: "16.1.6", "next-intl": "4.0.0" } }));
    writeFileSync(join(root, "tsconfig.json"), JSON.stringify({ compilerOptions: { paths: { "@/*": ["./*"] } } }));
    writeFileSync(join(root, "next.config.ts"), `const nextConfig = {};\nexport default nextConfig;\n`);
    mkdirSync(join(root, "app", "[locale]", "about"), { recursive: true });
    mkdirSync(join(root, "app", "about"), { recursive: true });
    writeFileSync(join(root, "app", "layout.tsx"), `export default function L({ children }: any) { return (<html lang="en"><body>{children}</body></html>); }`);
    writeFileSync(join(root, "app", "about", "page.tsx"), `export default function A(){ return <h1>About</h1>; }`);
    writeFileSync(join(root, "app", "[locale]", "about", "page.tsx"), `export default function A2(){ return <h1>About 2</h1>; }`);
    git(["init", "-q"]);
    git(["config", "user.email", "t@example.com"]);
    git(["config", "user.name", "t"]);
    git(["add", "-A"]);
    git(["commit", "-qm", "init"]);
    const config = { ...baseConfig(), routing: "prefix" } as unknown as TransiaConfig;
    expect(() => setupNextIntlPrefix(root, config, "npm", { move: true }, () => true)).toThrow(/already exists/i);
    expect(execFileSync("git", ["status", "--porcelain"], { cwd: root }).toString()).toBe("");
  });
});
