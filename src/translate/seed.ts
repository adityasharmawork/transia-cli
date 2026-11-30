import { resolve } from "node:path";
import { readCatalogs } from "../output/reader.js";
import { generateKey } from "../utils/crypto.js";
import { mergeTranslations, type ExtractedString } from "../state/manager.js";
import type { TransiaState, TransiaConfig } from "../state/schema.js";

/**
 * Adopt translations that already exist in the committed catalogs but are
 * missing from state (audit BT-8). `.transia-state.json` is git-ignored, so a
 * fresh clone or a CI job starts with empty state — without this it would
 * re-translate, and pay for, the whole app. A catalog value under
 * `generateKey(source text)` was written for exactly that text (the key embeds
 * its hash), so it is the right translation — or the user's hand edit of it,
 * which should win anyway. Values the validator rejects are NOT adopted: they
 * are re-translated, and returned in `replace` so the writer OVERWRITES them
 * (it otherwise keeps existing catalog values). The source locale is never seeded.
 */
export function seedFromCatalogs(
  projectRoot: string,
  config: TransiaConfig,
  state: TransiaState,
  extracted: Map<string, ExtractedString>,
  locales: string[],
  isUsable: (original: string, value: string, locale: string) => boolean,
): { adopted: number; replace: Map<string, Set<string>> } {
  const catalogs = readCatalogs(resolve(projectRoot, config.output.path), config.output.format, locales);
  let adopted = 0;
  const replace = new Map<string, Set<string>>();
  for (const locale of locales) {
    if (locale === config.sourceLocale) continue;
    const catalog = catalogs.get(locale) ?? {};
    for (const [hash, str] of extracted) {
      if (state.strings[hash]?.translations[locale]) continue;
      const key = generateKey(str.original, hash);
      const value = catalog[key];
      if (typeof value !== "string" || value.length === 0) continue;
      if (!isUsable(str.original, value, locale)) {
        if (!replace.has(locale)) replace.set(locale, new Set());
        replace.get(locale)!.add(key);
        continue;
      }
      mergeTranslations(state, hash, str, locale, value, "catalog");
      adopted++;
    }
  }
  return { adopted, replace };
}
