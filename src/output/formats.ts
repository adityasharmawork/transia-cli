import { resolve } from "node:path";
import type { TransiaState, TransiaConfig } from "../state/schema.js";
import { generateKey, isGeneratedKeyFor } from "../utils/crypto.js";
import { readCatalogFiles } from "./reader.js";
import { toI18nextPluralEntries, pluralSuffixKeys } from "./i18next-plural.js";
import { mergeCatalogs, type MergeOptions } from "./merge.js";
import { writeOutputFiles } from "./writer.js";

export type OutputFormat = "next-intl" | "i18next";

export interface OutputFile {
  path: string;
  content: string;
}

/**
 * Build the in-memory `locale -> (key -> value)` catalogs from state.
 * This is the pre-serialization shape shared by file generation and merging.
 */
export function buildCatalogs(
  state: TransiaState,
  locales: string[],
  sourceLocale: string,
): Map<string, Record<string, string>> {
  const byLocale = new Map<string, Record<string, string>>();
  for (const locale of [sourceLocale, ...locales]) {
    byLocale.set(locale, {});
  }

  for (const [hash, entry] of Object.entries(state.strings)) {
    const key = generateKey(entry.original, hash);

    byLocale.get(sourceLocale)![key] = entry.original;

    for (const locale of locales) {
      const translation = entry.translations[locale];
      if (translation) {
        byLocale.get(locale)![key] = translation.value;
      }
    }
  }

  return byLocale;
}

/** Serialize in-memory catalogs to on-disk files for the chosen format. */
export function serializeCatalogs(
  catalogs: Map<string, Record<string, string>>,
  outputPath: string,
  format: OutputFormat,
): OutputFile[] {
  return format === "next-intl"
    ? generateNextIntlFiles(catalogs, outputPath)
    : generateI18nextFiles(catalogs, outputPath);
}

/**
 * Generate output translation files from state (regenerate from scratch).
 * Retained for callers that want a pure projection of state; the write path
 * now prefers writeMergedCatalogs so existing files and hand edits survive.
 */
export function generateOutputFiles(
  state: TransiaState,
  outputPath: string,
  format: OutputFormat,
  locales: string[],
  sourceLocale: string,
): OutputFile[] {
  return serializeCatalogs(
    buildCatalogs(state, locales, sourceLocale),
    outputPath,
    format,
  );
}

/**
 * Write translations by MERGING freshly generated values into the existing
 * on-disk catalogs, rather than regenerating from scratch. This is what makes
 * a fresh clone, a partial failure, and a hand edit all non-destructive:
 * committed locale files are the source of truth.
 */
export interface WriteMergedOptions extends Omit<MergeOptions, "liveKeys"> {
  /**
   * Every string extracted from source on THIS run (hash → original). It seeds
   * the source catalog (so it mirrors the source even if no translation landed)
   * and defines which Transia keys are still live for `prune`.
   */
  live?: Map<string, string>;
  /**
   * Keys referenced in source as translator-call arguments (`t("key")`). After
   * `apply`, an applied string is no longer EXTRACTED (it's a t() call now) but
   * is still live — prune must keep it (R2a review).
   */
  referenced?: Set<string>;
}

export function writeMergedCatalogs(
  projectRoot: string,
  state: TransiaState,
  config: TransiaConfig,
  locales: string[],
  opts: WriteMergedOptions,
): number {
  const format = config.output.format;
  const outputPath = resolve(projectRoot, config.output.path);
  const allLocales = [config.sourceLocale, ...locales];

  const files = readCatalogFiles(outputPath, format, allLocales);
  const existing = new Map([...files].map(([l, f]) => [l, f.flat]));
  const generated = buildCatalogs(state, locales, config.sourceLocale);

  let liveKeys: Set<string> | undefined;
  if (opts.live) {
    liveKeys = new Set(opts.referenced ?? []);
    const source = generated.get(config.sourceLocale)!;
    for (const [hash, original] of opts.live) {
      const key = generateKey(original, hash);
      liveKeys.add(key);
      source[key] = original;
    }
  }

  // A key is Transia's only if it is exactly generateKey(its source text).
  const sourceText = (key: string): string | undefined =>
    generated.get(config.sourceLocale)?.[key] ?? existing.get(config.sourceLocale)?.[key];
  const isOwnedKey = (key: string): boolean => {
    const text = sourceText(key);
    return text !== undefined && isGeneratedKeyFor(key, text);
  };

  const merged = mergeCatalogs(existing, generated, {
    force: opts.force,
    prune: opts.prune,
    liveKeys,
    isOwnedKey,
    overwrite: opts.overwrite,
  });

  const out: OutputFile[] = [];
  for (const locale of allLocales) {
    const before = existing.get(locale) ?? {};
    const after = merged.get(locale) ?? {};
    // Start from the file as written and apply ONLY Transia's changes, so nested
    // namespaces, numbers, arrays and untouched values survive verbatim (BT-1/BT-9).
    const tree = structuredClone(files.get(locale)?.raw ?? {});
    for (const [key, value] of Object.entries(after)) {
      if (before[key] !== value) {
        // Never replace a non-string the user put at this key (the flat view
        // only sees strings, so it looks absent) — even with --force.
        if (format === "next-intl" && Object.hasOwn(tree, key) && typeof tree[key] !== "string") continue;
        if (format === "i18next") setI18nextEntry(tree, key, value, locale);
        else setEntry(tree, key, value, format);
      }
    }
    for (const key of Object.keys(before)) {
      if (!(key in after)) deleteEntry(tree, key, format);
    }
    out.push({
      path:
        format === "next-intl"
          ? resolve(outputPath, `${locale}.json`)
          : resolve(outputPath, locale, "translation.json"),
      content: JSON.stringify(sortTopLevel(tree), null, 2) + "\n",
    });
  }

  writeOutputFiles(out);
  return out.length;
}

/** next-intl keys are top-level; i18next keys are dot paths into nested objects. */
function setEntry(
  tree: Record<string, unknown>,
  key: string,
  value: string,
  format: OutputFormat,
): void {
  if (format === "next-intl") {
    tree[key] = value;
    return;
  }
  const parts = key.split(".");
  let node = tree;
  for (const part of parts.slice(0, -1)) {
    if (!node[part] || typeof node[part] !== "object" || Array.isArray(node[part])) node[part] = {};
    node = node[part] as Record<string, unknown>;
  }
  node[parts[parts.length - 1]] = value;
}

/**
 * i18next: a plural message is stored as key_one / key_other … (R14); anything
 * else as one string with {{x}} interpolation. Stale forms of the key (a plain
 * string or suffix keys from before) are replaced, never left beside it.
 */
function setI18nextEntry(tree: Record<string, unknown>, key: string, value: string, locale: string): void {
  const plural = toI18nextPluralEntries(value, locale);
  for (const k of pluralSuffixKeys(key)) deleteEntry(tree, k, "i18next", false);
  if (!plural) {
    setEntry(tree, key, toI18nextInterp(value), "i18next");
    return;
  }
  // The base key holds `other`: i18next's fallback for a missing category and
  // for a non-number count (it would otherwise render the raw key).
  setEntry(tree, key, plural.base, "i18next");
  for (const [category, text] of Object.entries(plural.forms)) setEntry(tree, `${key}_${category}`, text, "i18next");
}

function deleteEntry(tree: Record<string, unknown>, key: string, format: OutputFormat, withPluralForms = true): void {
  if (format === "next-intl") {
    delete tree[key];
    return;
  }
  // A removed i18next plural takes all of its forms with it.
  if (withPluralForms) for (const k of pluralSuffixKeys(key)) deleteEntry(tree, k, format, false);
  const parts = key.split(".");
  let node: unknown = tree;
  for (const part of parts.slice(0, -1)) {
    if (!node || typeof node !== "object") return;
    node = (node as Record<string, unknown>)[part];
  }
  if (node && typeof node === "object") delete (node as Record<string, unknown>)[parts[parts.length - 1]];
}

/** Deterministic output: sort top-level keys; nested objects keep the author's order. */
function sortTopLevel(tree: Record<string, unknown>): Record<string, unknown> {
  // fromEntries defines OWN properties, so a "__proto__" key stays a key instead
  // of setting the prototype (and being dropped from the output).
  return Object.fromEntries(Object.keys(tree).sort().map((k) => [k, tree[k]]));
}

/**
 * next-intl format: locales/en.json, locales/es.json
 */
function generateNextIntlFiles(
  translations: Map<string, Record<string, string>>,
  outputPath: string,
): OutputFile[] {
  const files: OutputFile[] = [];

  for (const [locale, strings] of translations) {
    // Sort keys for deterministic output
    const sorted: Record<string, string> = {};
    for (const key of Object.keys(strings).sort()) {
      sorted[key] = strings[key];
    }

    files.push({
      path: resolve(outputPath, `${locale}.json`),
      content: JSON.stringify(sorted, null, 2) + "\n",
    });
  }

  return files;
}

/**
 * i18next format: locales/en/translation.json, locales/es/translation.json
 */
/**
 * i18next uses double-brace interpolation (`{{name}}`); our in-memory/state and
 * next-intl form is single-brace (`{name}`). Convert only on the way to disk.
 */
function toI18nextInterp(value: string): string {
  return value.replace(/\{([^{}]+)\}/g, "{{$1}}");
}

function generateI18nextFiles(
  translations: Map<string, Record<string, string>>,
  outputPath: string,
): OutputFile[] {
  const files: OutputFile[] = [];

  for (const [locale, strings] of translations) {
    // Convert interpolation to i18next's {{x}} form, then nest.
    const converted: Record<string, string> = {};
    for (const [k, v] of Object.entries(strings)) converted[k] = toI18nextInterp(v);
    const nested = buildNestedObject(converted);

    files.push({
      path: resolve(outputPath, locale, "translation.json"),
      content: JSON.stringify(nested, null, 2) + "\n",
    });
  }

  return files;
}

/**
 * Convert flat dot-separated keys to nested object.
 * { "dashboard.title": "X" } → { dashboard: { title: "X" } }
 */
function buildNestedObject(
  flat: Record<string, string>,
): Record<string, unknown> {
  const result: Record<string, unknown> = {};

  const sortedKeys = Object.keys(flat).sort();
  for (const key of sortedKeys) {
    const parts = key.split(".");
    let current = result;

    for (let i = 0; i < parts.length - 1; i++) {
      if (!(parts[i] in current) || typeof current[parts[i]] !== "object") {
        current[parts[i]] = {};
      }
      current = current[parts[i]] as Record<string, unknown>;
    }

    current[parts[parts.length - 1]] = flat[key];
  }

  return result;
}
