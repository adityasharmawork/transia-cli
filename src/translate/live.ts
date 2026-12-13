import { readFileSync } from "node:fs";
import { relative, resolve } from "node:path";
import { glob } from "glob";
import type { TransiaConfig } from "../state/schema.js";
import { loadState, type ExtractedString } from "../state/manager.js";
import { extractStringsFromSource } from "../parser/extractor.js";
import { scanReferencedKeys } from "../parser/referenced-keys.js";
import { readCatalogs } from "../output/reader.js";
import { generateKey, hashString, isGeneratedKeyFor } from "../utils/crypto.js";

/**
 * "Live" strings: the ones the app still renders. That is every string still
 * hardcoded in source (extracted) plus every string already APPLIED — the source
 * now calls t("key"), so extraction can't see it, but it still needs a
 * translation in every locale. translate, status and smart mode all measure
 * against this one set, so a string deleted from the code never counts as
 * "missing" (audit C3-9) and a fresh clone with committed catalogs isn't "empty"
 * (C3-16).
 */

/** Files matched by the config's include globs (minus exclude), deduplicated. */
export async function discoverSourceFiles(projectRoot: string, config: TransiaConfig): Promise<string[]> {
  const files: string[] = [];
  for (const pattern of config.include) {
    files.push(...(await glob(pattern, { cwd: projectRoot, ignore: config.exclude, absolute: true })));
  }
  return [...new Set(files)];
}

export interface Extraction {
  /** hash -> string, for every translatable string still hardcoded in source. */
  extracted: Map<string, ExtractedString>;
  parseErrors: number;
  parseErrorMessages: string[];
}

/** Extract every translatable string from `files` with the config's options. */
export function extractFromFiles(projectRoot: string, config: TransiaConfig, files: string[]): Extraction {
  const extracted = new Map<string, ExtractedString>();
  let parseErrors = 0;
  const parseErrorMessages: string[] = [];
  const nextIntl = config.output.format === "next-intl";
  for (const file of files) {
    const result = extractStringsFromSource(
      readFileSync(file, "utf-8"),
      relative(projectRoot, file),
      config.apply?.excludeAttributes ?? [],
      {
        richText: nextIntl, // rich text is next-intl only
        plural: true, // i18next stores plurals as key_one/key_other … (R14)
        sourceLocale: config.sourceLocale, // must match apply (same hashes)
        icu: nextIntl, // ICU escaping is next-intl only
        includeAttributes: config.apply?.includeAttributes ?? [],
      },
    );
    if (result.errors.length > 0) {
      parseErrors += result.errors.length;
      parseErrorMessages.push(...result.errors);
    }
    for (const str of result.strings) {
      extracted.set(str.hash, { original: str.original, context: str.context, source: str.source });
    }
  }
  return { extracted, parseErrors, parseErrorMessages };
}

export interface AppliedRecovery {
  /** Every Transia-shaped key referenced anywhere in code, or null when no scan was needed. */
  referenced: Set<string> | null;
  /** How many applied strings were added to `extracted`. */
  applied: number;
  /** Referenced keys whose English was edited in the source catalog after apply. */
  edited: string[];
}

/**
 * Strings already APPLIED (the source now calls t("key")) are still live: a
 * locale added after apply must get them too. Extraction can't see them, so
 * recover each referenced Transia key's ENGLISH from the source catalog — after
 * apply that is the only place the copy lives, and the user may have edited it
 * there — falling back to state only when the catalog lacks the key. Accepted
 * only when the key is provably generateKey(original) (R11). Adds them to
 * `extracted` in place.
 */
export async function recoverAppliedStrings(
  projectRoot: string,
  config: TransiaConfig,
  extracted: Map<string, ExtractedString>,
): Promise<AppliedRecovery> {
  const fromState = new Map<string, { original: string; context: string | null; source: string }>();
  try {
    for (const [hash, e] of Object.entries(loadState(projectRoot).strings)) {
      fromState.set(generateKey(e.original, hash), {
        original: e.original,
        context: e.context ?? null,
        source: e.sources[0] ?? "(applied)",
      });
    }
  } catch {
    // No/unreadable state (fresh clone): the source catalog covers it.
  }
  let sourceCatalog: Record<string, string> = {};
  try {
    sourceCatalog =
      readCatalogs(resolve(projectRoot, config.output.path), config.output.format, [config.sourceLocale]).get(
        config.sourceLocale,
      ) ?? {};
  } catch {
    // An unreadable catalog is reported where it's written.
  }
  // Nothing Transia generated could match: skip the project-wide scan.
  if (fromState.size === 0 && !Object.keys(sourceCatalog).some((k) => isGeneratedKeyFor(k, sourceCatalog[k]))) {
    return { referenced: null, applied: 0, edited: [] };
  }
  const referenced = await scanReferencedKeys(projectRoot);
  let applied = 0;
  const edited: string[] = [];
  for (const key of referenced) {
    const english = sourceCatalog[key];
    const st = fromState.get(key);
    let original: string;
    if (english !== undefined) {
      if (!isGeneratedKeyFor(key, english)) {
        // English edited after apply: the key no longer represents this text.
        // Never translate the stale wording, never overwrite the edit.
        if (st) edited.push(key);
        continue;
      }
      original = english;
    } else if (st) {
      original = st.original;
    } else {
      continue;
    }
    const hash = hashString(original);
    if (generateKey(original, hash) !== key || extracted.has(hash)) continue;
    extracted.set(hash, { original, context: st?.context ?? null, source: st?.source ?? `(applied) ${key}` });
    applied++;
  }
  return { referenced, applied, edited };
}

/** Every live string (hardcoded + applied), quietly — for status and smart mode. */
export async function collectLiveStrings(
  projectRoot: string,
  config: TransiaConfig,
): Promise<Extraction & AppliedRecovery & { files: number }> {
  const files = await discoverSourceFiles(projectRoot, config);
  const extraction = extractFromFiles(projectRoot, config, files);
  const recovery = await recoverAppliedStrings(projectRoot, config, extraction.extracted);
  return { ...extraction, ...recovery, files: files.length };
}

export interface LocaleCoverage {
  locale: string;
  translated: number;
  missing: number;
}

export interface Coverage {
  /** Live strings (hardcoded + applied). */
  total: number;
  /** Per target locale, in config order. */
  locales: LocaleCoverage[];
  /** Transia keys in the source catalog that no live string uses (`translate --prune` drops them). */
  unused: number;
  /** Files that failed to parse — their strings are missing from `total`. */
  parseErrors: number;
}

/**
 * Translation coverage of the live strings, read from the committed catalogs —
 * what the app actually serves. Needs no state file, so it works on a fresh
 * clone. A malformed catalog throws (the same error translate reports).
 */
export async function computeCoverage(projectRoot: string, config: TransiaConfig): Promise<Coverage> {
  const live = await collectLiveStrings(projectRoot, config);
  const keys = [...live.extracted].map(([hash, s]) => generateKey(s.original, hash));
  const catalogs = readCatalogs(resolve(projectRoot, config.output.path), config.output.format, [
    config.sourceLocale,
    ...config.targetLocales,
  ]);
  const locales = config.targetLocales.map((locale) => {
    const catalog = catalogs.get(locale) ?? {};
    const translated = keys.filter((k) => typeof catalog[k] === "string" && catalog[k].trim() !== "").length;
    return { locale, translated, missing: keys.length - translated };
  });
  const liveKeys = new Set(keys);
  const source = catalogs.get(config.sourceLocale) ?? {};
  const unused = Object.keys(source).filter((k) => !liveKeys.has(k) && isGeneratedKeyFor(k, source[k])).length;
  return { total: keys.length, locales, unused, parseErrors: live.parseErrors };
}
