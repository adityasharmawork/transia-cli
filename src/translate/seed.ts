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
 * which should win anyway. Values the validator rejects are NOT adopted (they
 * get re-translated). Returns how many (string, locale) pairs were adopted.
 */
export function seedFromCatalogs(
  projectRoot: string,
  config: TransiaConfig,
  state: TransiaState,
  extracted: Map<string, ExtractedString>,
  locales: string[],
  isUsable: (original: string, value: string, locale: string) => boolean,
): number {
  const catalogs = readCatalogs(resolve(projectRoot, config.output.path), config.output.format, locales);
  let adopted = 0;
  for (const locale of locales) {
    const catalog = catalogs.get(locale) ?? {};
    for (const [hash, str] of extracted) {
      if (state.strings[hash]?.translations[locale]) continue;
      const value = catalog[generateKey(str.original, hash)];
      if (typeof value !== "string" || value.length === 0) continue;
      if (!isUsable(str.original, value, locale)) continue;
      mergeTranslations(state, hash, str, locale, value, "catalog");
      adopted++;
    }
  }
  return adopted;
}
