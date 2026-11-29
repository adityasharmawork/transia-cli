import { createHash } from "node:crypto";

export function hashString(str: string): string {
  return createHash("sha256").update(str, "utf8").digest("hex");
}

/**
 * Generate a stable, readable key from a string with a hash suffix for uniqueness.
 * "Welcome to Dashboard" → "welcome_to_dashboard_a1b2c3"
 *
 * IMPORTANT: This function is the single source of truth for key generation.
 * Both output/formats.ts and commands/apply.ts must use this same function
 * to ensure translation keys match between generated files and applied code.
 */
export function generateKey(original: string, hash: string): string {
  const base = keySlug(original);
  return base ? `${base}_${hash.slice(0, 6)}` : hash.slice(0, 16);
}

function keySlug(original: string): string {
  return original
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, "")
    .trim()
    .replace(/\s+/g, "_")
    .slice(0, 50);
}

/**
 * True if `key` is exactly what Transia generates for `original` — i.e.
 * `generateKey(original, hashString(original))`, since the recorder hashes the
 * same text it stores as the source value. Precise ownership: a hand-written key
 * that merely LOOKS generated (`feedback_cafe12` → "Leave feedback", or even
 * `item_000001` → "Item") is not Transia's, so `--prune` never removes it. A key
 * whose source text was hand-edited is no longer "owned" either — never pruned,
 * which is the safe direction.
 */
export function isGeneratedKeyFor(key: string, original: string): boolean {
  return key === generateKey(original, hashString(original));
}

/**
 * True if `key` has the shape {@link generateKey} produces (`slug_` + 6 hex, or
 * 16 hex). Used to scope destructive operations (`--prune`) to keys Transia
 * manages, so hand-written keys (`Nav`, `count`, `welcome_back`) are never removed.
 */
export function isGeneratedKey(key: string): boolean {
  return /^[a-z0-9_]{0,50}_[0-9a-f]{6}$/.test(key) || /^[0-9a-f]{16}$/.test(key);
}
