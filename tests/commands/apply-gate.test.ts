import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { mkdtempSync, writeFileSync, readFileSync, rmSync, mkdirSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { applyCommand } from "../../src/commands/apply";
import { recordCandidates } from "../../src/parser/candidates";
import { parseTscDiagnostics, newDiagnostics, resolveLocalTsc } from "../../src/transform/typecheck";

// R8b (audit BA-6, E2-12, BA-8): the type-check gate judges only errors apply
// INTRODUCED (pre-existing ones are common in real repos), runs the project's own
// TypeScript without npx (Windows), shows WHY it failed, and --dry-run reports
// only what a real run would write.

const TS = resolve(__dirname, "../../node_modules/typescript");

function project(files: Record<string, string>, opts: { typescript?: boolean } = {}) {
  const root = mkdtempSync(join(tmpdir(), "transia-gate-"));
  writeFileSync(
    join(root, "transia.config.json"),
    JSON.stringify({
      version: 2,
      sourceLocale: "en",
      targetLocales: ["es"],
      provider: { name: "gemini" },
      include: ["src/**/*.tsx"],
      exclude: [],
      output: { format: "next-intl", path: "locales" },
    }),
  );
  writeFileSync(
    join(root, "tsconfig.json"),
    JSON.stringify({
      compilerOptions: { jsx: "preserve", strict: false, noEmit: true, module: "esnext", moduleResolution: "bundler", skipLibCheck: true },
      include: ["src", "types.d.ts"],
    }),
  );
  writeFileSync(join(root, "types.d.ts"), "declare namespace JSX { interface IntrinsicElements { [k: string]: any } }\n");
  mkdirSync(join(root, "node_modules", "next-intl"), { recursive: true });
  writeFileSync(join(root, "node_modules", "next-intl", "package.json"), JSON.stringify({ name: "next-intl", types: "index.d.ts" }));
  writeFileSync(
    join(root, "node_modules", "next-intl", "index.d.ts"),
    "export declare function useTranslations(): ((key: string, values?: any) => string) & { rich: any };\n",
  );
  if (opts.typescript !== false) symlinkSync(TS, join(root, "node_modules", "typescript"), "dir");
  mkdirSync(join(root, "src"));
  const strings: Record<string, unknown> = {};
  for (const [name, src] of Object.entries(files)) {
    writeFileSync(join(root, "src", name), src);
    for (const c of recordCandidates(src, `src/${name}`)) {
      strings[c.hash] = {
        original: c.sanitized,
        context: null,
        sources: [`src/${name}:1`],
        translations: { es: { value: `ES ${c.sanitized}`, translatedAt: "2026-11-30T00:00:00.000Z", provider: "test" } },
      };
    }
  }
  writeFileSync(join(root, ".transia-state.json"), JSON.stringify({ version: 2, lastRun: "2026-11-30T00:00:00.000Z", strings }));
  return root;
}

let out: string[];
let roots: string[] = [];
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
const mk = (files: Record<string, string>, opts?: { typescript?: boolean }) => {
  const r = project(files, opts);
  roots.push(r);
  return r;
};

const PAGE = `export function Page() {\n  return <p>Hello world</p>;\n}\n`;

describe("diagnostics helpers", () => {
  const OUT = [
    "src/a.tsx(3,7): error TS2322: Type 'string' is not assignable to type '\"Save\"'.",
    "src/b.ts(1,14): error TS2322: Type 'string' is not assignable to type 'number'.",
    "  continuation line of the previous message",
  ].join("\n");
  it("parses tsc --pretty false output", () => {
    expect(parseTscDiagnostics(OUT).map((d) => [d.file, d.line, d.code])).toEqual([
      ["src/a.tsx", 3, "TS2322"],
      ["src/b.ts", 1, "TS2322"],
    ]);
  });
  it("a diagnostic that only MOVED (same file/code/message, new line) is not new", () => {
    const before = parseTscDiagnostics("src/b.ts(1,14): error TS2322: Type 'string' is not assignable to type 'number'.");
    expect(newDiagnostics(before, parseTscDiagnostics(OUT)).map((d) => d.file)).toEqual(["src/a.tsx"]);
  });
  it("resolves the project's own TypeScript, or nothing", () => {
    expect(resolveLocalTsc(mk({ "page.tsx": PAGE }))).toMatch(/typescript[\\/]bin[\\/]tsc$/);
    expect(resolveLocalTsc(mk({ "page.tsx": PAGE }, { typescript: false }))).toBeNull();
  });
});

describe("apply's type-check gate", () => {
  it("BA-6: a pre-existing type error elsewhere doesn't roll back a clean apply", async () => {
    const root = mk({ "page.tsx": PAGE, "other.tsx": `export const n: number = "not a number" as any as string;\n` });
    await applyCommand(root, {});
    expect(readFileSync(join(root, "src", "page.tsx"), "utf8")).toContain("useTranslations");
    expect(out.join("\n")).toMatch(/pre-existing/i);
  }, 60_000);

  it("E2-12: an error apply introduces rolls back AND shows the diagnostic", async () => {
    const src = `function Btn(p: { label: "Save" | "Cancel" }) {\n  return <button>{p.label}</button>;\n}\nexport function Page() {\n  return <Btn label="Save" />;\n}\n`;
    const root = mk({ "page.tsx": src });
    const err = await applyCommand(root, {}).catch((e) => e);
    expect(err?.message ?? "").toMatch(/restored 1 file/);
    expect(readFileSync(join(root, "src", "page.tsx"), "utf8")).toBe(src);
    expect(out.join("\n") + (err?.message ?? "")).toMatch(/page\.tsx.*TS2322/s);
  }, 60_000);

  it("without TypeScript installed in the project, the gate is skipped with a warning (never `npx tsc`)", async () => {
    const root = mk({ "page.tsx": PAGE }, { typescript: false });
    await applyCommand(root, {});
    expect(readFileSync(join(root, "src", "page.tsx"), "utf8")).toContain("useTranslations");
    expect(out.join("\n")).toMatch(/TypeScript isn't installed/i);
  }, 60_000);
});

describe("BA-8: --dry-run reports only what a real run would write", () => {
  it("a file whose transform wouldn't re-parse is reported as skipped, not 'Would apply'", async () => {
    const broken = `export function Page() {\n  const n = 010;\n  return <p>Hello world</p>;\n}\n`; // parses with recovery, not strictly
    const root = mk({ "page.tsx": broken });
    await applyCommand(root, { dryRun: true });
    const text = out.join("\n");
    expect(text).not.toMatch(/Would apply 1 replacements/);
    expect(text).toMatch(/1 file\(s\) skipped/);
  });
});

describe("R8b review", () => {
  it("#1 a pre-existing SYNTAX error (tsc then skips all type checking) makes the gate inconclusive — never 'passed'", async () => {
    const root = mk({ "page.tsx": PAGE, "wip.tsx": "export const = ;\n" });
    await applyCommand(root, {});
    const text = out.join("\n");
    expect(text).not.toMatch(/Type check passed/);
    expect(text).toMatch(/inconclusive/i);
    expect(readFileSync(join(root, "src", "page.tsx"), "utf8")).toContain("useTranslations"); // kept for review
  }, 60_000);

  it("#2 a solution-style tsconfig (Vite: files [] + references) is really checked", async () => {
    const src = `function Btn(p: { label: "Save" | "Cancel" }) {\n  return <button>{p.label}</button>;\n}\nexport function Page() {\n  return <Btn label="Save" />;\n}\n`;
    const root = mk({ "page.tsx": src });
    const app = readFileSync(join(root, "tsconfig.json"), "utf8");
    writeFileSync(join(root, "tsconfig.app.json"), app);
    writeFileSync(join(root, "tsconfig.node.json"), JSON.stringify({ compilerOptions: { noEmit: true }, include: [] }));
    writeFileSync(
      join(root, "tsconfig.json"),
      `{\n  // Vite template\n  "files": [],\n  "references": [{ "path": "./tsconfig.app.json" }, { "path": "./tsconfig.node.json" }]\n}\n`,
    );
    const err = await applyCommand(root, {}).catch((e) => e);
    expect(err?.message ?? "").toMatch(/restored 1 file/);
    expect(readFileSync(join(root, "src", "page.tsx"), "utf8")).toBe(src);
  }, 60_000);

  it("a dry run doesn't promise a file outside the project root (the real run refuses it)", async () => {
    const root = mk({ "page.tsx": PAGE });
    const shared = join(root, "..", `shared-${Date.now()}`);
    mkdirSync(shared);
    roots.push(shared);
    writeFileSync(join(shared, "Card.tsx"), PAGE);
    const cfg = JSON.parse(readFileSync(join(root, "transia.config.json"), "utf8"));
    cfg.include = [`../${shared.split(/[\\/]/).pop()}/*.tsx`];
    writeFileSync(join(root, "transia.config.json"), JSON.stringify(cfg));
    await applyCommand(root, { dryRun: true });
    const text = out.join("\n");
    expect(text).not.toMatch(/Would apply/);
    expect(text).toMatch(/1 file\(s\) skipped/);
  });
});

describe("R8b review — helpers", () => {
  it("parses file-less diagnostics (tsconfig/options errors)", async () => {
    const { parseTscDiagnostics } = await import("../../src/transform/typecheck");
    expect(parseTscDiagnostics("error TS5101: Option 'baseUrl' is deprecated.").map((d) => d.code)).toEqual(["TS5101"]);
  });
  it("syntax / options / crash diagnostics make a baseline inconclusive; type errors don't", async () => {
    const { inconclusiveReason, parseTscDiagnostics } = await import("../../src/transform/typecheck");
    expect(inconclusiveReason(parseTscDiagnostics("src/a.ts(1,1): error TS2322: x"))).toBeNull();
    expect(inconclusiveReason(parseTscDiagnostics("src/w.ts(1,14): error TS1134: Variable declaration expected."))).toMatch(/syntax/);
    expect(inconclusiveReason(parseTscDiagnostics("error TS5101: Option 'baseUrl' is deprecated."))).toMatch(/config/);
    expect(inconclusiveReason([{ file: "(tsc)", line: 0, code: "TSC", message: "crashed", text: "tsc: crashed" }])).toMatch(/tsc/);
  });
});
