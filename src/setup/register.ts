import { existsSync, readFileSync, appendFileSync, lstatSync } from "node:fs";
import { resolve } from "node:path";
import writeFileAtomic from "write-file-atomic";
import { createProject } from "../api/client.js";
import { saveConfig } from "../state/manager.js";
import type { TransiaConfig } from "../state/schema.js";
import { logger } from "../utils/logger.js";

/** .gitignore patterns that cover `.env.local` (leading whitespace is significant in gitignore). */
const ENV_LOCAL_PATTERN = /^\/?(\.env\.local|\.env\*\.local|\.env\*|\*\.local|\.env\.\*)\s*$/;
/** A negation that re-includes it (`!.env.local`, `!.env*.local`). */
const ENV_LOCAL_NEGATION = /^!\/?\.env(\*|\.local|\*\.local)\s*$/;

/** Is `.env.local` ignored? The LAST matching line wins, like git. */
function envLocalIgnored(content: string): boolean {
  let ignored = false;
  for (const raw of content.split(/\r?\n/)) {
    if (ENV_LOCAL_PATTERN.test(raw)) ignored = true;
    else if (ENV_LOCAL_NEGATION.test(raw)) ignored = false;
  }
  return ignored;
}

/**
 * Entries to add to .gitignore (`existing` = its content, or null if there is
 * none). The project API key written to .env.local is a secret: make sure it
 * can't be committed, even in a repo whose .gitignore doesn't cover `.env*`
 * (audit BS-8).
 */
export function gitignoreAdditions(existing: string | null, opts: { wroteSecret: boolean }): string[] {
  const content = existing ?? "";
  const entries: string[] = [];
  if (opts.wroteSecret && !envLocalIgnored(content)) entries.push(".env.local");
  if (!content.includes(".transia-state.json")) entries.push(".transia-state.json");
  if (!content.includes(".transia-state.json.bak")) entries.push(".transia-state.json.bak");
  return entries;
}

/**
 * Keep Transia's state — and the .env.local secret — out of git. A secret is
 * protected even when there is no .gitignore yet (one is created).
 */
export function protectGitignore(projectRoot: string, wroteSecret: boolean): void {
  const gitignorePath = resolve(projectRoot, ".gitignore");
  const hasGitignore = existsSync(gitignorePath);
  if (!hasGitignore && !wroteSecret) return;
  const entries = gitignoreAdditions(hasGitignore ? readFileSync(gitignorePath, "utf-8") : null, { wroteSecret });
  if (entries.length > 0) {
    appendFileSync(gitignorePath, "\n# Transia\n" + entries.join("\n") + "\n");
    logger.debug("Added Transia entries to .gitignore");
  }
}

/**
 * Write this project's API key to .env.local. A key from a PREVIOUS
 * registration must be replaced — the key is returned only once, and usage and
 * managed billing used to go to the old project (audit C3-8). Every such line
 * is replaced (dotenv uses the LAST); `export` is kept; atomic write. A
 * symlinked (shared, monorepo) .env.local is never rewritten. Returns true when
 * the key was written.
 */
function writeProjectKey(projectRoot: string, apiKey: string): boolean {
  const envLocalPath = resolve(projectRoot, ".env.local");
  const envContent = existsSync(envLocalPath) ? readFileSync(envLocalPath, "utf-8") : "";
  const keyLine = /^([ \t]*(?:export[ \t]+)?)TRANSIA_PROJECT_API_KEY[ \t]*=.*$/gm;
  if (!keyLine.test(envContent)) {
    appendFileSync(envLocalPath, `\n# Transia project API key (for managed provider)\nTRANSIA_PROJECT_API_KEY=${apiKey}\n`, {
      mode: 0o600,
    });
    return true;
  }
  if (lstatSync(envLocalPath).isSymbolicLink()) {
    logger.warn(
      ".env.local is a symlink to a shared file, so Transia didn't change it. Set TRANSIA_PROJECT_API_KEY there to this project's new key (shown once in the dashboard).",
    );
    return false;
  }
  let first = true;
  const updated = envContent
    .replace(keyLine, (_m, prefix: string) => {
      if (!first) return "\u0000DROP\u0000";
      first = false;
      return `${prefix}TRANSIA_PROJECT_API_KEY=${apiKey}`;
    })
    .replace(/\u0000DROP\u0000\r?\n?/g, "");
  writeFileAtomic.sync(envLocalPath, updated, { mode: 0o600 });
  logger.info("Replaced TRANSIA_PROJECT_API_KEY in .env.local with this project's key.");
  return true;
}

/**
 * Register the project on the Transia dashboard: saves projectId + publicKey to
 * the config (safe to commit) and the project API key to .env.local (git-ignored).
 * Throws when the server can't be reached — callers decide how loud to be.
 * Returns whether the secret was written (so .gitignore must cover it).
 */
export async function registerProject(projectRoot: string, config: TransiaConfig, name: string): Promise<{ wroteSecret: boolean }> {
  const result = await createProject({
    name,
    sourceLocale: config.sourceLocale,
    targetLocales: config.targetLocales,
    outputFormat: config.output.format,
  });
  config.projectId = result.project._id;
  config.publicKey = result.project.publicKey;
  saveConfig(projectRoot, config);
  return { wroteSecret: writeProjectKey(projectRoot, result.project.apiKey) };
}
