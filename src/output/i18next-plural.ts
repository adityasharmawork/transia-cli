import { isGeneratedKey } from "../utils/crypto.js";
import { categoriesOf, oneIsExactlyOne, oneMembers, splitPlural } from "./plural-rules.js";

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
 * i18next text is literal (no ICU quoting), so arms are split on braces only;
 * extraction never lets a literal `{`, `}` or `#` into an i18next plural.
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
 * show the wrong number, so `other` is used instead (number right, grammar
 * approximate).
 */
function oneForm(arms: Map<string, string>, locale: string): { text: string | undefined; routeZero: boolean } {
  if (oneIsExactlyOne(locale)) return { text: arms.get("=1") ?? arms.get("one"), routeZero: false };
  const forms = [arms.get("one"), arms.get("=1")].filter((t): t is string => t !== undefined);
  const withCount = forms.find((t) => t.includes("#"));
  if (withCount !== undefined) return { text: withCount, routeZero: false };
  if (forms.length > 0 && oneMembers(locale).every((n) => n <= 1)) return { text: forms[0], routeZero: true };
  return { text: undefined, routeZero: false };
}

/**
 * One ICU plural message → its i18next suffix entries for `locale`, e.g.
 * `{ one: "{{count}} file", other: "{{count}} files" }`. Every category the
 * locale needs is written (a missing one falls back to `other`); `=0` becomes
 * `_zero`; `_one` per {@link oneForm}. Null when the message isn't a
 * whole-message plural on `count` with plain arms (it is then written as a
 * plain string).
 */
export function toI18nextPluralEntries(message: string, locale: string): Record<string, string> | null {
  const p = splitPlural(message);
  if (!p || p.arg !== "count") return null;
  const { arms } = p;
  if (!arms.has("other")) return null;
  // A nested argument with a format (`{x, select, …}`) has no i18next form.
  for (const text of arms.values()) if (/\{\s*[A-Za-z0-9_]+\s*,/.test(text)) return null;

  const cats = categoriesOf(locale);
  const other = arms.get("other")!;
  const out: Record<string, string> = {};
  const zero = cats.includes("zero") ? (arms.get("zero") ?? arms.get("=0")) : arms.get("=0");
  if (zero !== undefined) out.zero = zero;
  let routeZero = false;
  for (const c of cats) {
    if (c === "zero") continue;
    let v = arms.get(c);
    if (c === "one") {
      const one = oneForm(arms, locale);
      v = one.text;
      routeZero = one.routeZero;
    }
    out[c] = v ?? other;
  }
  // fr-like: the literal one-form serves 1; count 0 is routed to `_zero`
  // (i18next tries it first for 0 in every language).
  if (routeZero && out.zero === undefined) out.zero = other;
  out.other = other;
  for (const c of Object.keys(out)) out[c] = toI18nextText(out[c]);
  return out;
}

/** The suffix keys a plural at `key` may occupy. */
export function pluralSuffixKeys(key: string): string[] {
  return CATEGORY_ORDER.map((c) => `${key}_${c}`);
}

/**
 * Fold Transia's suffix keys (`<generated key>_one` …, with `_other` present)
 * in a FLAT catalog (interpolation already `{x}`) back into one ICU message
 * per key — the exact inverse of toI18nextPluralEntries for the source text, so
 * ownership (key = generateKey(text)) still holds. A user's own plural keys
 * (`item_one`) aren't Transia-shaped and are left alone.
 */
export function foldI18nextPlurals(flat: Record<string, string>, locale: string): Record<string, string> {
  const groups = new Map<string, Map<string, string>>();
  for (const [key, value] of Object.entries(flat)) {
    const m = /^(.+)_(zero|one|two|few|many|other)$/.exec(key);
    if (!m || !isGeneratedKey(m[1])) continue;
    if (!groups.has(m[1])) groups.set(m[1], new Map());
    groups.get(m[1])!.set(m[2], value);
  }
  if (groups.size === 0) return flat;

  const cats = categoriesOf(locale);
  const exactOne = oneIsExactlyOne(locale);
  const out = { ...flat };
  for (const [base, forms] of groups) {
    if (!forms.has("other")) continue;
    const arms: string[] = [];
    for (const c of CATEGORY_ORDER) {
      const text = forms.get(c);
      if (text === undefined) continue;
      const selector = c === "zero" && !cats.includes("zero") ? "=0" : c === "one" && exactOne ? "=1" : c;
      arms.push(`${selector} {${text.replace(/\{count\}/g, "#")}}`);
      delete out[`${base}_${c}`];
    }
    out[base] = `{count, plural, ${arms.join(" ")}}`;
  }
  return out;
}
