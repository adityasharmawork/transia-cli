import { isGeneratedKey } from "../utils/crypto.js";

export interface MergeOptions {
  /** Overwrite an existing value with the freshly generated one. */
  force: boolean;
  /** Remove Transia keys whose source string no longer exists (see `liveKeys`). */
  prune: boolean;
  /**
   * Keys of every string extracted from source on THIS run. Pruning is judged
   * against this set — never against what this run happened to translate — so a
   * fresh clone, a failed batch or a provider outage can't delete good
   * translations (audit BT-3). Without it, prune is a no-op (safe default).
   */
  liveKeys?: Set<string>;
  /**
   * Does Transia own this key? Defaults to the generated-key SHAPE; the writer
   * passes the precise check (key === generateKey(its source text)) so a
   * hand-written key that only looks generated is never pruned.
   */
  isOwnedKey?: (key: string) => boolean;
  /** Per-locale keys whose existing value is known-bad: a fresh value replaces it. */
  overwrite?: Map<string, Set<string>>;
}

/**
 * Merge freshly generated translations into the existing on-disk catalogs.
 *
 * The committed locale files are the source of truth, so the default is
 * conservative: existing values win, nothing is dropped. This is what makes a
 * fresh clone (empty generated set), a partial provider failure (incomplete
 * generated set), and a hand edit all non-destructive.
 *
 * - A generated key is written only when it is absent from `existing`, unless
 *   `force` is set (then it overwrites).
 * - An existing key is removed only when `prune` is set, it is a key Transia
 *   generated (`isGeneratedKey`), and its source string is no longer live.
 *   Hand-written keys are never pruned.
 */
export function mergeCatalogs(
  existing: Map<string, Record<string, string>>,
  generated: Map<string, Record<string, string>>,
  opts: MergeOptions,
): Map<string, Record<string, string>> {
  const result = new Map<string, Record<string, string>>();
  const locales = new Set<string>([...existing.keys(), ...generated.keys()]);

  for (const locale of locales) {
    const existingEntries = existing.get(locale) ?? {};
    const generatedEntries = generated.get(locale) ?? {};
    const merged: Record<string, string> = { ...existingEntries };

    for (const [key, value] of Object.entries(generatedEntries)) {
      // An empty existing value ("" — e.g. left by i18next-parser for a t("key")
      // call) is a gap, not a translation: fill it (R13b review).
      const blank = key in existingEntries && existingEntries[key].trim() === "";
      if (opts.force || !(key in existingEntries) || blank || opts.overwrite?.get(locale)?.has(key)) {
        merged[key] = value;
      }
    }

    if (opts.prune && opts.liveKeys) {
      const owned = opts.isOwnedKey ?? isGeneratedKey;
      for (const key of Object.keys(merged)) {
        if (owned(key) && !opts.liveKeys.has(key)) {
          delete merged[key];
        }
      }
    }

    result.set(locale, merged);
  }

  return result;
}
