import { config } from "dotenv";
import { resolve } from "node:path";
import { existsSync } from "node:fs";

/**
 * Load the project's `.env.local` then `.env` into `process.env` (best-effort).
 * Shared by BYOK key loading and managed mode (which previously never loaded
 * env files, so the key written to `.env.local` by `init` was invisible).
 * Returns the filenames that were loaded. `quiet` suppresses dotenv's stdout.
 */
export function loadProjectEnv(projectRoot: string): string[] {
  const loaded: string[] = [];
  for (const name of [".env.local", ".env"]) {
    const p = resolve(projectRoot, name);
    if (existsSync(p)) {
      const before = new Set(Object.keys(process.env));
      config({ path: p, quiet: true });
      for (const key of Object.keys(process.env)) if (!before.has(key)) fromProjectFiles.add(key);
      loaded.push(name);
    }
  }
  return loaded;
}

/**
 * Variables a project file put in process.env (dotenv never overrides the real
 * environment, so anything already set came from the shell / CI). A cloned
 * repository controls its own .env files — so a value from one must never
 * decide where a token is sent.
 */
const fromProjectFiles = new Set<string>();
export function setByProjectFile(name: string): boolean {
  return fromProjectFiles.has(name);
}
