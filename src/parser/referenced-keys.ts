import { readFileSync } from "node:fs";
import { extname } from "node:path";
import { glob } from "glob";
import { parse } from "@babel/parser";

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

/**
 * `text` with every comment blanked (same length, newlines kept), so a key
 * mentioned only in commented-out code or a doc comment isn't a reference — it
 * kept dead keys alive through --prune and revived them into new locales and
 * coverage. Comment ranges come from Babel (strings, regexes, JSX and templates
 * are handled exactly). A file that doesn't parse is returned unchanged: keeping
 * a key is the safe direction.
 */
export function withoutComments(text: string, file: string): string {
  const ext = extname(file).toLowerCase();
  const plugins: Array<"typescript" | "jsx"> =
    ext === ".ts" || ext === ".mts" || ext === ".cts" ? ["typescript"] : ext === ".tsx" ? ["typescript", "jsx"] : ["jsx"];
  let comments: Array<{ start?: number | null; end?: number | null }> | null | undefined;
  try {
    const ast = parse(text, { sourceType: "unambiguous", plugins, errorRecovery: false, allowReturnOutsideFunction: true });
    comments = ast.comments;
  } catch {
    return text;
  }
  if (!comments || comments.length === 0) return text;
  let out = "";
  let at = 0;
  for (const c of comments) {
    if (typeof c.start !== "number" || typeof c.end !== "number") continue;
    out += text.slice(at, c.start) + text.slice(c.start, c.end).replace(/[^\n]/g, " ");
    at = c.end;
  }
  return out + text.slice(at);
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
    // Parse only files that mention a key-shaped token at all (cheap filter).
    if (referencedKeysInText(text).size === 0) continue;
    for (const key of referencedKeysInText(withoutComments(text, file))) keys.add(key);
  }
  return keys;
}
