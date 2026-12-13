/** CLDR plural facts shared by the validator and the i18next plural codec. */

/** The locale's cardinal plural categories (Intl.PluralRules). */
export function categoriesOf(locale: string): string[] {
  try {
    return [...new Intl.PluralRules(locale).resolvedOptions().pluralCategories];
  } catch {
    return ["one", "other"];
  }
}

/** Whole numbers 0–1000 in the locale's `one` category (en: [1]; fr: [0, 1]; ru: [1, 21, 31, …]). */
export function oneMembers(locale: string): number[] {
  try {
    const pr = new Intl.PluralRules(locale);
    const out: number[] = [];
    for (let n = 0; n <= 1000; n++) if (pr.select(n) === "one") out.push(n);
    return out;
  } catch {
    return [1];
  }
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
