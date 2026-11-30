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

/** Parse `tsc --pretty false` output (one diagnostic per line; continuation lines ignored). */
export function parseTscDiagnostics(output: string): TscDiagnostic[] {
  const out: TscDiagnostic[] = [];
  for (const raw of output.split(/\r?\n/)) {
    const m = DIAGNOSTIC.exec(raw.trim());
    if (m) out.push({ file: m[1].replace(/\\/g, "/"), line: Number(m[2]), code: m[4], message: m[5], text: raw.trim() });
  }
  return out;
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
  try {
    execFileSync(process.execPath, [tsc, "--noEmit", "--pretty", "false"], {
      cwd: projectRoot,
      stdio: ["ignore", "pipe", "pipe"],
      maxBuffer: 64 * 1024 * 1024,
    });
    return { status: "ok", diagnostics: [] };
  } catch (error) {
    const e = error as { stdout?: Buffer; stderr?: Buffer; message?: string };
    const output = `${e.stdout?.toString() ?? ""}\n${e.stderr?.toString() ?? ""}`;
    const diagnostics = parseTscDiagnostics(output);
    if (diagnostics.length > 0) return { status: "ok", diagnostics };
    const first = output.trim().split(/\r?\n/)[0] || e.message || "tsc failed";
    return {
      status: "ok",
      diagnostics: [{ file: "(tsc)", line: 0, code: "TSC", message: first, text: `tsc: ${first}` }],
    };
  }
}
