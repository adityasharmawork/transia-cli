import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";

export type PackageManager = "pnpm" | "yarn" | "npm" | "bun";

const LOCKFILES: Array<[string, PackageManager]> = [
  ["pnpm-lock.yaml", "pnpm"],
  ["yarn.lock", "yarn"],
  ["bun.lock", "bun"],
  ["bun.lockb", "bun"],
  ["package-lock.json", "npm"],
];

/** `packageManager: "pnpm@9.1.0"` → "pnpm" (Corepack's field), or null. */
function fromPackageJson(dir: string): PackageManager | null {
  try {
    const pkg = JSON.parse(readFileSync(resolve(dir, "package.json"), "utf-8"));
    const name = typeof pkg.packageManager === "string" ? pkg.packageManager.split("@")[0] : "";
    return name === "pnpm" || name === "yarn" || name === "npm" || name === "bun" ? name : null;
  } catch {
    return null;
  }
}

/**
 * The package manager that owns `projectRoot`. Walks UP from the project: in a
 * monorepo the app (apps/web) has no lockfile of its own — the workspace root
 * does, and running npm there breaks `workspace:*` dependencies (audit C3-11).
 * At each level, Corepack's `packageManager` field wins over lockfiles; the
 * nearest level wins overall. Defaults to npm.
 */
export function detectPackageManager(projectRoot: string): PackageManager {
  for (const dir of searchDirs(projectRoot)) {
    const declared = fromPackageJson(dir);
    if (declared) return declared;
    for (const [file, pm] of LOCKFILES) {
      if (existsSync(resolve(dir, file))) return pm;
    }
  }
  return "npm";
}

/**
 * The project dir and its ancestors up to (and including) the git root — a
 * stray lockfile or `packageManager` above the repo (e.g. in ~) must not
 * switch the package manager (R11 review). Outside git: the project dir only.
 */
function searchDirs(projectRoot: string): string[] {
  const dirs: string[] = [];
  let dir = resolve(projectRoot);
  for (;;) {
    dirs.push(dir);
    if (existsSync(resolve(dir, ".git"))) return dirs;
    const parent = dirname(dir);
    if (parent === dir) return [resolve(projectRoot)];
    dir = parent;
  }
}

/** `<pm> add|install <packages…>` arguments. */
export function installArgs(pm: PackageManager, packages: string[]): string[] {
  return pm === "npm" ? ["install", ...packages] : ["add", ...packages];
}
