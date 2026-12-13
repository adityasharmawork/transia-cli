import { readFileSync } from "node:fs";
import { glob } from "glob";

/**
 * A quoted token shaped like a key Transia generates (`slug_` + 6 hex, or 16 hex
 * — see utils/crypto.ts#generateKey), in "…", '…' or `…`.
 */
const GENERATED_KEY_TOKEN = /["'`]([a-z0-9_]{0,50}_[0-9a-f]{6}|[0-9a-f]{16})["'`]/g;

/** Every generated-key-shaped token quoted anywhere in `text`. */
export function referencedKeysInText(text: string): Set<string> {
  const keys = new Set<string>();
  for (const m of text.matchAll(GENERATED_KEY_TOKEN)) keys.add(m[1]);
  return keys;
}

const CODE_FILES = "**/*.{js,jsx,ts,tsx,mjs,cjs,mts,cts}";
const IGNORED = [
  "**/node_modules/**",
  "**/.next/**",
  "**/dist/**",
  "**/build/**",
  "**/out/**",
  "**/coverage/**",
  "**/.git/**",
  "**/.transia-backup/**",
  // Build / deploy output that can hold stale copies of old keys (R11 review).
  "**/.vercel/**",
  "**/.turbo/**",
  "**/.open-next/**",
  "**/storybook-static/**",
  "**/public/**",
];

/**
 * Keys still referenced anywhere in the project's code — `t("key")`,
 * `t(cond ? "a" : "b")`, `const NAV = ["key", …]`, `<Trans i18nKey="key">`, a
 * custom hook in a `.ts` file outside `include`, a server action. `--prune` must
 * keep all of them: an applied string is no longer EXTRACTED (it's a t() call),
 * but it is live. Deliberately a plain text scan of every JS/TS file, ignoring
 * the include/exclude globs: Transia keys are distinctive enough that a false
 * match only keeps one more key, which is the safe direction.
 */
export async function scanReferencedKeys(projectRoot: string): Promise<Set<string>> {
  const files = await glob(CODE_FILES, { cwd: projectRoot, ignore: IGNORED, absolute: true, nodir: true });
  const keys = new Set<string>();
  for (const file of files) {
    let text: string;
    try {
      text = readFileSync(file, "utf-8");
    } catch {
      continue; // unreadable file: nothing to reference
    }
    for (const key of referencedKeysInText(text)) keys.add(key);
  }
  return keys;
}
