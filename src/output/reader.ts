import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { TransiaError, ExitCode } from "../utils/errors.js";
import type { OutputFormat } from "./formats.js";
import { foldI18nextPlurals } from "./i18next-plural.js";

/**
 * Read the existing on-disk translation catalogs.
 *
 * The committed locale files are the source of truth; this reader lets the
 * writer merge new translations into them instead of regenerating from scratch
 * (which is what destroyed hand edits and wiped data on fresh clones).
 *
 * Returns a flat `key -> value` map per locale. For i18next the nested JSON is
 * flattened back to dot-separated keys so both formats share one shape. A
 * missing file yields an empty map (not an error); malformed JSON is an error
 * so we never silently treat a corrupt catalog as "empty" and overwrite it.
 */
export function readCatalogs(
  outputPath: string,
  format: OutputFormat,
  locales: string[],
): Map<string, Record<string, string>> {
  const out = new Map<string, Record<string, string>>();
  for (const [locale, file] of readCatalogFiles(outputPath, format, locales)) {
    out.set(locale, file.flat);
  }
  return out;
}

export interface CatalogFile {
  /**
   * The parsed file exactly as written (nested namespaces, numbers, arrays, …).
   * The writer starts from this so content Transia does not own survives (BT-1).
   */
  raw: Record<string, unknown>;
  /** The string entries Transia merges over (i18next interpolation normalized). */
  flat: Record<string, string>;
}

/** Read each locale file as both its raw JSON tree and its flat string view. */
export function readCatalogFiles(
  outputPath: string,
  format: OutputFormat,
  locales: string[],
): Map<string, CatalogFile> {
  const catalogs = new Map<string, CatalogFile>();

  for (const locale of locales) {
    const filePath =
      format === "next-intl"
        ? resolve(outputPath, `${locale}.json`)
        : resolve(outputPath, locale, "translation.json");

    if (!existsSync(filePath)) {
      catalogs.set(locale, { raw: {}, flat: {} });
      continue;
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(readFileSync(filePath, "utf-8"));
    } catch (error) {
      throw new TransiaError(
        ExitCode.STATE_ERROR,
        `Could not parse translation file "${filePath}": ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }

    // A non-object top level (array/primitive) isn't a catalog Transia can merge
    // into — refuse rather than overwrite the user's content (R2a review).
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new TransiaError(
        ExitCode.STATE_ERROR,
        `Translation file "${filePath}" must contain a JSON object at the top level; refusing to overwrite it.`,
      );
    }
    const raw = parsed as Record<string, unknown>;
    // i18next plurals are stored as key_one / key_other …: fold them back into
    // the one message Transia keeps per key (R14).
    const flat =
      format === "next-intl"
        ? toStringRecord(raw)
        : foldI18nextPlurals(fromI18nextInterp(flattenCatalog(raw)), locale);

    catalogs.set(locale, { raw, flat });
  }

  return catalogs;
}

/**
 * Convert i18next double-brace interpolation (`{{name}}`) back to the
 * single-brace form used in-memory and by next-intl. Keeps the merge pipeline
 * working in one interpolation space regardless of output format.
 */
function fromI18nextInterp(flat: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(flat)) {
    out[k] = v.replace(/\{\{([^{}]+)\}\}/g, "{$1}");
  }
  return out;
}

/** Coerce an already-flat object into a string record, dropping non-strings. */
function toStringRecord(value: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  if (value && typeof value === "object") {
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (typeof v === "string") out[k] = v;
    }
  }
  return out;
}

/**
 * Flatten a nested catalog `{ a: { b: "X" } }` to `{ "a.b": "X" }`.
 * Inverse of `formats.ts#buildNestedObject`.
 */
function flattenCatalog(
  obj: Record<string, unknown>,
  prefix = "",
  out: Record<string, string> = {},
): Record<string, string> {
  for (const [key, value] of Object.entries(obj)) {
    const path = prefix ? `${prefix}.${key}` : key;
    if (value && typeof value === "object" && !Array.isArray(value)) {
      flattenCatalog(value as Record<string, unknown>, path, out);
    } else if (typeof value === "string") {
      out[path] = value;
    }
  }
  return out;
}
