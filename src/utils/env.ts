import { config, parse } from "dotenv";
import { join, resolve } from "node:path";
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

/** TRANSIA_TOKEN, unless it came from a project file (then: the saved login). */
export function operatorToken(): string | undefined {
  const token = process.env.TRANSIA_TOKEN;
  return token && !setByProjectFiles.has("TRANSIA_TOKEN") ? token : undefined;
}

/**
 * May this TRANSIA_API_URL receive a token? Only if no project `.env*` file
 * defines it, in any letter case: Transia's own loader reads them (and on
 * Windows a lower-case key sets the same variable), and `bun run`, dotenv-cli
 * and the like load them into the environment before Transia even starts.
 */
export function apiUrlFromOperator(): boolean {
  return !definedInProjectEnvFiles("TRANSIA_API_URL");
}

/** Files that env loaders read (not .env.example / .sample / .template / .dist). */
const ENV_FILE = /^\.env(?:\.(?!example$|sample$|template$|dist$)[^/]+)?$/i;

function definedInProjectEnvFiles(name: string): boolean {
  for (const dir of new Set([process.cwd(), ...projectRoots])) {
    let entries: string[];
    try {
      entries = readdirSync(dir);
    } catch {
      continue;
    }
    for (const file of entries) {
      if (!ENV_FILE.test(file)) continue;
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
