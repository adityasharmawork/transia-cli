/** CLDR plural facts shared by the validator and the i18next plural codec. */

/** The locale's cardinal plural categories (Intl.PluralRules). */
export function categoriesOf(locale: string): string[] {
  try {
    return [...new Intl.PluralRules(locale).resolvedOptions().pluralCategories];
  } catch {
    return ["one", "other"];
  }
}

const membersCache = new Map<string, number[]>();

/** Whole numbers 0–1000 in one of the locale's categories (lv zero: [0, 10, 11, …]). Cached per locale. */
export function membersOf(locale: string, category: string): number[] {
  const key = `${locale}\u0000${category}`;
  const hit = membersCache.get(key);
  if (hit) return hit;
  const got = computeMembers(locale, category);
  membersCache.set(key, got);
  return got;
}

function computeMembers(locale: string, category: string): number[] {
  try {
    const pr = new Intl.PluralRules(locale);
    const out: number[] = [];
    for (let n = 0; n <= 1000; n++) if (pr.select(n) === category) out.push(n);
    return out;
  } catch {
    return category === "one" ? [1] : [];
  }
}

/** Whole numbers 0–1000 in the locale's `one` category (en: [1]; fr: [0, 1]; ru: [1, 21, 31, …]). */
export function oneMembers(locale: string): number[] {
  return membersOf(locale, "one");
}

/**
 * Can an i18next catalog in `locale` hold an EXACT `=0` / `=1` text? i18next
 * matches categories, plus a special `_zero` for 0. `=0` is exact unless the
 * locale's CLDR `zero` covers more than 0 (lv: 10–20). `=1` is exact where `one`
 * is {1}, or {0, 1} with 0 routed to `_zero` (fr, pt); where `one` also means
 * 21, 31 … (ru, lv) only a text showing the count fits; with no `one` (ja) never.
 */
export function exactStorable(locale: string, selector: "=0" | "=1"): "yes" | "with-count" | "no" {
  if (selector === "=0") {
    if (!categoriesOf(locale).includes("zero")) return "yes";
    const z = membersOf(locale, "zero");
    return z.length === 1 && z[0] === 0 ? "yes" : "no";
  }
  const one = oneMembers(locale);
  if (one.length === 0) return "no";
  if (one.every((n) => n <= 1) && one.includes(1)) return "yes";
  return "with-count";
}

/** True if the locale's `one` category means exactly 1 among whole numbers 0–1000. */
export function oneIsExactlyOne(locale: string): boolean {
  const m = oneMembers(locale);
  return m.length === 1 && m[0] === 1;
}

/**
 * `{arg, plural, sel {text} …}` spanning the WHOLE message → its argument and
 * arms (selector → raw text); null otherwise. Brace-depth based (i18next text
 * has no ICU quoting; for ICU text a quoted brace could mis-split — callers
 * only use this for checks and for i18next).
 */
export function splitPlural(message: string): { arg: string; arms: Map<string, string> } | null {
  const head = /^\{\s*([A-Za-z0-9_]+)\s*,\s*plural\s*,/.exec(message);
  if (!head) return null;
  const arms = new Map<string, string>();
  let i = head[0].length;
  for (;;) {
    while (i < message.length && /\s/.test(message[i])) i++;
    if (message[i] === "}") break;
    const start = i;
    while (i < message.length && !/[\s{}]/.test(message[i])) i++;
    const selector = message.slice(start, i);
    while (i < message.length && /\s/.test(message[i])) i++;
    if (!selector || message[i] !== "{") return null;
    const bodyStart = i + 1;
    let depth = 0;
    do {
      if (message[i] === "{") depth++;
      else if (message[i] === "}") depth--;
      i++;
    } while (i < message.length && depth > 0);
    if (depth !== 0) return null;
    arms.set(selector, message.slice(bodyStart, i - 1));
  }
  // The plural must be the whole message (nothing after its closing brace).
  if (i !== message.length - 1) return null;
  return { arg: head[1], arms };
}

/**
 * The categories some whole number 0–1000 actually reaches, plus `other` (ICU
 * requires it). Drops only `many` in practice: es/fr/pt/it/ca/br… use it for
 * exact multiples of 1,000,000, cs/sk/lt for decimals — demanding it warned on
 * every plural (audit cycle 4).
 */
export function reachableCategories(locale: string): string[] {
  return categoriesOf(locale).filter((c) => c === "other" || membersOf(locale, c).length > 0);
}

/** Does an exact `=N` form cover category `c` in this locale (it means exactly N)? */
export function exactCovers(locale: string, c: string, exactValues: Set<number>): boolean {
  const m = membersOf(locale, c);
  return m.length === 1 && exactValues.has(m[0]);
}
