import { isGeneratedKey, isGeneratedKeyFor } from "../utils/crypto.js";
import { categoriesOf, membersOf, oneIsExactlyOne, oneMembers, splitPlural } from "./plural-rules.js";

/**
 * i18next plurals (R14). Inside Transia a plural is ONE ICU message — what the
 * translator and validator handle for every locale:
 *   {count, plural, =0 {No files} =1 {One file} other {# files}}
 * An i18next catalog can't hold that: i18next (v21+, JSON v4) stores one entry
 * per CLDR category and picks it with Intl.PluralRules for `t(key, { count })`:
 *   key_zero (count 0, any language) · key_one · key_two · key_few · key_many · key_other
 * This module converts at the catalog boundary only — written as suffix keys,
 * read back (folded) into the one message, so state, seeding, coverage, merge
 * and prune keep working on a single key.
 *
 * Only forms that exist are written: i18next falls back by itself. The base key
 * is written too, holding the `other` text — i18next uses it for a category with
 * no form AND when `count` isn't a number (it would otherwise render the raw
 * key). i18next text is literal (no ICU quoting), so arms are split on braces
 * only; extraction never lets a literal `{`, `}` or `#` into an i18next plural.
 */

const CATEGORY_ORDER = ["zero", "one", "two", "few", "many", "other"] as const;

/** `#` → {{count}}, `{x}` → {{x}}. */
const toI18nextText = (text: string): string => text.replace(/#/g, "{count}").replace(/\{([^{}]+)\}/g, "{{$1}}");

/**
 * The text for i18next's `_one`, which serves EVERY number in the locale's
 * `one` category — i18next has no exact-1 match. Where `one` means exactly 1
 * (en, de, es, pl) the exact `=1` text is right. Elsewhere a form that shows the
 * count (`#`) is right for every `one` number; a LITERAL one ("Un message",
 * "Одно сообщение" — real model output) is right only where `one` is {0, 1}
 * (fr), with 0 routed to `_zero`; where `one` also means 21, 31 … (ru) it would
 * show the wrong number, so no `_one` is written (the base = other is used).
 */
function oneForm(arms: Map<string, string>, locale: string): { text: string | undefined; routeZero: boolean } {
  if (oneIsExactlyOne(locale)) return { text: arms.get("=1") ?? arms.get("one"), routeZero: false };
  const forms = [arms.get("one"), arms.get("=1")].filter((t): t is string => t !== undefined);
  const withCount = forms.find((t) => t.includes("#") || t.includes("{count}"));
  if (withCount !== undefined) return { text: withCount, routeZero: false };
  if (forms.length > 0 && oneMembers(locale).every((n) => n <= 1)) return { text: forms[0], routeZero: true };
  return { text: undefined, routeZero: false };
}

export interface I18nextPlural {
  /** The base key's text: the `other` form (fallback). */
  base: string;
  /** category → text, only for forms that exist. */
  forms: Record<string, string>;
}

/**
 * One ICU plural message → its i18next forms for `locale`, e.g.
 * `{ base: "{{count}} files", forms: { one: "One file", other: "{{count}} files" } }`.
 * `=0` → `_zero` (unless the locale's zero covers more than 0, lv); `_one` per
 * {@link oneForm}; two/few/many only when the translation has them. Null when
 * the message isn't a whole-message plural on `count` with plain arms and an
 * `other` (it is then written as a plain string — the validator rejects such
 * translations for i18next).
 */
export function toI18nextPluralEntries(message: string, locale: string): I18nextPlural | null {
  const p = splitPlural(message);
  if (!p || p.arg !== "count") return null;
  const { arms } = p;
  const other = arms.get("other");
  if (other === undefined) return null;
  // A nested argument with a format (`{x, select, …}`) has no i18next form.
  for (const text of arms.values()) if (/\{\s*[A-Za-z0-9_]+\s*,/.test(text)) return null;

  const cats = categoriesOf(locale);
  const forms: Record<string, string> = {};
  if (cats.includes("zero")) {
    const z = membersOf(locale, "zero");
    const zeroIsZero = z.length === 1 && z[0] === 0;
    const text = arms.get("zero") ?? (zeroIsZero ? arms.get("=0") : undefined);
    if (text !== undefined) forms.zero = text;
  } else if (arms.has("=0")) {
    forms.zero = arms.get("=0")!;
  }
  if (cats.includes("one")) {
    const one = oneForm(arms, locale);
    if (one.text !== undefined) forms.one = one.text;
    // fr-like: the literal one-form serves 1; 0 goes to `_zero` (i18next tries
    // it first for 0 in every language).
    if (one.routeZero && forms.zero === undefined) forms.zero = other;
  }
  for (const c of ["two", "few", "many"]) {
    if (!cats.includes(c)) continue;
    // A category meaning exactly N (ar/he `two` = 2) can hold an exact `=N` text.
    const only = membersOf(locale, c);
    const text = arms.get(c) ?? (only.length === 1 ? arms.get(`=${only[0]}`) : undefined);
    if (text !== undefined) forms[c] = text;
  }
  forms.other = other;
  for (const c of Object.keys(forms)) forms[c] = toI18nextText(forms[c]);
  return { base: forms.other, forms };
}

/** The suffix keys a plural at `key` may occupy. */
export function pluralSuffixKeys(key: string): string[] {
  return CATEGORY_ORDER.map((c) => `${key}_${c}`);
}

/**
 * Fold Transia's suffix keys (`<generated key>_one` …, with `_other` present)
 * in a FLAT catalog (interpolation already `{x}`) back into one ICU message per
 * key. i18next forms lose whether `_zero`/`_one` meant an exact `=0`/`=1` or a
 * category, and which forms were routed copies of `other` — so every reading is
 * tried and the one whose content hash IS the key wins (the source catalog folds
 * back to exactly the extracted message, in any source locale: ownership,
 * recovery, coverage and prune hold). Translations have no such key match and
 * read in the locale's own terms. A user's plural keys (`item_one`) aren't
 * Transia-shaped, and a base key with its own different text isn't Transia's
 * plural — both are left alone; empty forms are ignored.
 */
export function foldI18nextPlurals(flat: Record<string, string>, locale: string): Record<string, string> {
  const groups = new Map<string, Map<string, string>>();
  for (const [key, value] of Object.entries(flat)) {
    const m = /^(.+)_(zero|one|two|few|many|other)$/.exec(key);
    if (!m || !isGeneratedKey(m[1]) || value.trim() === "") continue;
    if (!groups.has(m[1])) groups.set(m[1], new Map());
    groups.get(m[1])!.set(m[2], value.replace(/\{count\}/g, "#"));
  }
  if (groups.size === 0) return flat;

  const cats = categoriesOf(locale);
  const exactOne = oneIsExactlyOne(locale);
  const out = { ...flat };
  for (const [base, forms] of groups) {
    const other = forms.get("other");
    if (other === undefined) continue;
    const plain = flat[base];
    if (plain !== undefined && plain.replace(/\{count\}/g, "#") !== other) continue;

    // Each non-other form: its possible selectors, or dropped when it may be a
    // routed copy of `other`.
    const options: Array<Array<[string, string] | null>> = [];
    for (const c of CATEGORY_ORDER) {
      const text = forms.get(c);
      if (c === "other" || text === undefined) continue;
      const sels = c === "zero" ? ["=0", "zero"] : c === "one" ? ["=1", "one"] : [c];
      const opts: Array<[string, string] | null> = sels.map((sel) => [sel, text]);
      if (text === other) opts.push(null);
      options.push(opts);
    }
    const build = (chosen: Array<[string, string] | null>): string =>
      `{count, plural, ${[...chosen.filter((a): a is [string, string] => a !== null), ["other", other] as [string, string]]
        .map(([sel, t]) => `${sel} {${t}}`)
        .join(" ")}}`;
    let found: string | undefined;
    const walk = (i: number, chosen: Array<[string, string] | null>): void => {
      if (found !== undefined) return;
      if (i === options.length) {
        const msg = build(chosen);
        if (isGeneratedKeyFor(base, msg)) found = msg;
        return;
      }
      for (const o of options[i]) walk(i + 1, [...chosen, o]);
    };
    walk(0, []);
    if (found === undefined) {
      const preferred: Array<[string, string]> = [];
      for (const c of CATEGORY_ORDER) {
        const text = forms.get(c);
        if (c === "other" || text === undefined) continue;
        const sel = c === "zero" && !cats.includes("zero") ? "=0" : c === "one" && exactOne ? "=1" : c;
        preferred.push([sel, text]);
      }
      found = build(preferred);
    }
    for (const c of CATEGORY_ORDER) delete out[`${base}_${c}`];
    out[base] = found;
  }
  return out;
}
