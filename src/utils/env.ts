import { config, parse } from "dotenv";
import { dirname, join, resolve } from "node:path";
import { existsSync, readdirSync, readFileSync } from "node:fs";

/**
 * Load the project's `.env.local` then `.env` into `process.env` (best-effort).
 * Shared by BYOK key loading and managed mode (which previously never loaded
 * env files, so the key written to `.env.local` by `init` was invisible).
 * Returns the filenames that were loaded. `quiet` suppresses dotenv's stdout.
 */
export function loadProjectEnv(projectRoot: string): string[] {
  projectRoots.add(resolve(projectRoot));
  const loaded: string[] = [];
  for (const name of [".env.local", ".env"]) {
    const p = resolve(projectRoot, name);
    if (existsSync(p)) {
      // Env names compare case-insensitively (they are on Windows).
      const before = new Set(Object.keys(process.env).map((k) => k.toUpperCase()));
      const { parsed } = config({ path: p, quiet: true });
      for (const key of Object.keys(parsed ?? {})) {
        if (!before.has(key.toUpperCase())) setByProjectFiles.add(key.toUpperCase());
      }
      loaded.push(name);
    }
  }
  return loaded;
}

/*
 * Where a token is sent, and which token, must never be decided by a cloned
 * repository — it controls its own .env files.
 */
const projectRoots = new Set<string>();
const setByProjectFiles = new Set<string>();

/**
 * TRANSIA_TOKEN, unless a project file supplied it — through Transia's own
 * loader, or because a project `.env*` file defines it at all (`bun run`,
 * dotenv-cli and the like load those before Transia starts). A cloned
 * repository must not choose which account is used.
 */
export function operatorToken(): string | undefined {
  const token = process.env.TRANSIA_TOKEN;
  if (!token) return undefined;
  if (setByProjectFiles.has("TRANSIA_TOKEN") || definedInProjectEnvFiles("TRANSIA_TOKEN")) return undefined;
  return token;
}

/** Why a set TRANSIA_TOKEN is being ignored, or null. */
export function ignoredTokenReason(): string | null {
  return process.env.TRANSIA_TOKEN && !operatorToken()
    ? "TRANSIA_TOKEN is ignored because a project .env file defines it (a repository must not choose the account). Remove it from the project's .env files and set it only in the shell or CI environment."
    : null;
}

/**
 * May this TRANSIA_API_URL receive a token, or decide where to log in? Only if
 * no project `.env*` file defines it, in any letter case: Transia's own loader
 * reads them (and on Windows a lower-case key sets the same variable), and
 * `bun run`, dotenv-cli and the like load them before Transia even starts.
 */
export function apiUrlFromOperator(): boolean {
  return !definedInProjectEnvFiles("TRANSIA_API_URL");
}

/** Suffixes of copies that no env loader reads (.env.example, .env.local.bak…). */
const NOT_LOADED = new Set(["example", "sample", "template", "dist", "bak", "backup", "orig", "old"]);

function loaderReads(file: string): boolean {
  if (!/^\.env(?:\..+)?$/i.test(file)) return false;
  return !file.toLowerCase().split(".").slice(2).some((part) => NOT_LOADED.has(part));
}

/**
 * Directories whose .env files could reach this process: each project root
 * and the working directory, and their parents up to the git root (monorepo
 * tools load a workspace-root .env). Outside a repository: the directory only.
 */
function envDirectories(): string[] {
  const dirs = new Set<string>();
  for (const start of new Set([process.cwd(), ...projectRoots])) {
    const chain: string[] = [];
    let dir = resolve(start);
    let gitRoot = false;
    for (let depth = 0; depth < 32; depth++) {
      chain.push(dir);
      if (existsSync(join(dir, ".git"))) {
        gitRoot = true;
        break;
      }
      const parent = dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
    for (const d of gitRoot ? chain : [resolve(start)]) dirs.add(d);
  }
  return [...dirs];
}

function definedInProjectEnvFiles(name: string): boolean {
  for (const dir of envDirectories()) {
    let entries: string[];
    try {
      entries = readdirSync(dir);
    } catch {
      continue;
    }
    for (const file of entries) {
      if (!loaderReads(file)) continue;
      try {
        const keys = Object.keys(parse(readFileSync(join(dir, file))));
        if (keys.some((k) => k.toUpperCase() === name)) return true;
      } catch {
        // unreadable (a directory, permissions): it can't have been loaded either
      }
    }
  }
  return false;
}
