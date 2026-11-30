import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { createRequire } from "node:module";
import { execFileSync } from "node:child_process";

/** One `tsc --pretty false` diagnostic. */
export interface TscDiagnostic {
  file: string;
  line: number;
  code: string;
  message: string;
  /** The original output line, for display. */
  text: string;
}

const DIAGNOSTIC = /^(.+?)\((\d+),(\d+)\): error (TS\d+): (.*)$/;
/** A diagnostic with no file position — tsconfig / compiler-option errors. */
const GLOBAL_DIAGNOSTIC = /^error (TS\d+): (.*)$/;

/** Parse `tsc --pretty false` output (one diagnostic per line; continuation lines ignored). */
export function parseTscDiagnostics(output: string): TscDiagnostic[] {
  const out: TscDiagnostic[] = [];
  for (const raw of output.split(/\r?\n/)) {
    const line = raw.trim();
    const m = DIAGNOSTIC.exec(line);
    if (m) {
      out.push({ file: m[1].replace(/\\/g, "/"), line: Number(m[2]), code: m[4], message: m[5], text: line });
      continue;
    }
    const g = GLOBAL_DIAGNOSTIC.exec(line);
    if (g) out.push({ file: "(config)", line: 0, code: g[1], message: g[2], text: line });
  }
  return out;
}

/**
 * Why a baseline can't be used to judge a change, or null. tsc reports NO type
 * errors at all once a program has a syntax (TS1xxx) or options/config
 * (TS5xxx/TS6xxx) error, and a crashed run reports nothing — so "no new errors"
 * would be meaningless: the gate must say it couldn't check, never "passed".
 */
export function inconclusiveReason(baseline: TscDiagnostic[]): string | null {
  const num = (d: TscDiagnostic) => Number(d.code.slice(2));
  if (baseline.some((d) => d.code === "TSC")) return "tsc failed without reporting any errors";
  const syntax = baseline.find((d) => d.code !== "TSC" && num(d) >= 1000 && num(d) < 2000);
  if (syntax) return `the project has syntax errors, so tsc skips type checking (${syntax.text})`;
  const config = baseline.find((d) => d.code !== "TSC" && num(d) >= 5000 && num(d) < 7000);
  if (config) return `the project's tsconfig has errors, so tsc skips type checking (${config.text})`;
  return null;
}

/**
 * Diagnostics in `after` that weren't in `before`. Compared by file + code +
 * message as a MULTISET — never by line, because rewriting a file moves the
 * lines of the errors that were already there (audit BA-6).
 */
export function newDiagnostics(before: TscDiagnostic[], after: TscDiagnostic[]): TscDiagnostic[] {
  const key = (d: TscDiagnostic) => `${d.file}|${d.code}|${d.message}`;
  const remaining = new Map<string, number>();
  for (const d of before) remaining.set(key(d), (remaining.get(key(d)) ?? 0) + 1);
  const fresh: TscDiagnostic[] = [];
  for (const d of after) {
    const n = remaining.get(key(d)) ?? 0;
    if (n > 0) remaining.set(key(d), n - 1);
    else fresh.push(d);
  }
  return fresh;
}

/**
 * The project's OWN TypeScript compiler (`node_modules/typescript/bin/tsc`), or
 * null. Never `npx tsc`: without a shell it fails on Windows (`npx.cmd`), and
 * without a local install it resolves the unrelated `tsc` npm package (BA-6).
 */
export function resolveLocalTsc(projectRoot: string): string | null {
  try {
    const req = createRequire(resolve(projectRoot, "package.json"));
    const tsc = req.resolve("typescript/bin/tsc");
    return existsSync(tsc) ? tsc : null;
  } catch {
    return null;
  }
}

export type TypecheckRun =
  | { status: "skipped"; reason: string }
  | { status: "ok"; diagnostics: TscDiagnostic[] };

/**
 * The tsconfig(s) to check. A "solution-style" root config — `files: []` (and no
 * `include`) plus `references`, as in Vite's React-TS template — type-checks
 * nothing itself, so each referenced config is checked instead. Read with the
 * project's own TypeScript (tsconfig is JSON with comments).
 */
function configsToCheck(projectRoot: string, tsc: string): { configs: string[]; solution: boolean } {
  const root = resolve(projectRoot, "tsconfig.json");
  try {
    const req = createRequire(tsc);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const ts: any = req("../lib/typescript.js");
    const { config } = ts.readConfigFile(root, ts.sys.readFile);
    const refs: Array<{ path?: string }> = Array.isArray(config?.references) ? config.references : [];
    const emptyRoot = Array.isArray(config?.files) && config.files.length === 0 && config.include === undefined;
    if (refs.length > 0 && emptyRoot) {
      const configs = refs
        .map((r) => (r.path ? resolve(projectRoot, r.path) : null))
        .filter((p): p is string => p !== null)
        .map((p) => (p.endsWith(".json") ? p : resolve(p, "tsconfig.json")))
        .filter((p) => existsSync(p));
      if (configs.length > 0) return { configs, solution: true };
    }
  } catch {
    // Unreadable with the project's TypeScript → let tsc report it below.
  }
  return { configs: [root], solution: false };
}

/** One `tsc --noEmit -p <config>` run's diagnostics (a silent failure → a pseudo-diagnostic). */
function runTscOnce(projectRoot: string, tsc: string, config: string): TscDiagnostic[] {
  try {
    execFileSync(process.execPath, [tsc, "--noEmit", "--pretty", "false", "-p", config], {
      cwd: projectRoot,
      stdio: ["ignore", "pipe", "pipe"],
      maxBuffer: 64 * 1024 * 1024,
    });
    return [];
  } catch (error) {
    const e = error as { stdout?: Buffer; stderr?: Buffer; message?: string };
    const output = `${e.stdout?.toString() ?? ""}\n${e.stderr?.toString() ?? ""}`;
    const diagnostics = parseTscDiagnostics(output);
    if (diagnostics.length > 0) return diagnostics;
    const first = output.trim().split(/\r?\n/)[0] || e.message || "tsc failed";
    return [{ file: "(tsc)", line: 0, code: "TSC", message: first, text: `tsc: ${first}` }];
  }
}

/**
 * Run `tsc --noEmit` with the project's TypeScript (via the current Node binary,
 * so no shell or `.cmd` shim is involved) and return its diagnostics. A run that
 * fails without printing any diagnostic (bad tsconfig, crash) is reported as a
 * pseudo-diagnostic so the gate never mistakes it for "no errors".
 */
export function runTypecheck(projectRoot: string): TypecheckRun {
  if (!existsSync(resolve(projectRoot, "tsconfig.json"))) {
    return { status: "skipped", reason: "no tsconfig.json" };
  }
  const tsc = resolveLocalTsc(projectRoot);
  if (!tsc) {
    return { status: "skipped", reason: "TypeScript isn't installed in this project" };
  }
  const { configs, solution } = configsToCheck(projectRoot, tsc);
  const diagnostics: TscDiagnostic[] = [];
  for (const config of configs) {
    for (const d of runTscOnce(projectRoot, tsc, config)) {
      // A referenced config with nothing to check yet (e.g. Vite's node config) isn't an error.
      if (solution && d.code === "TS18003") continue;
      diagnostics.push(d);
    }
  }
  return { status: "ok", diagnostics };
}
