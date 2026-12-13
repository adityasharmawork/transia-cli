import { parse, TYPE, type MessageFormatElement } from "@formatjs/icu-messageformat-parser";
import { logger } from "../utils/logger.js";
import { exactCovers, oneMembers, reachableCategories, splitPlural } from "./plural-rules.js";
import { toI18nextPluralEntries } from "./i18next-plural.js";

export interface ValidationResult {
  valid: boolean;
  errors: string[];
  warnings: string[];
}

export function validateTranslation(
  key: string,
  original: string,
  translated: string,
  targetLocale?: string,
  /** next-intl messages are ICU (validated with the runtime parser); i18next's aren't. */
  format: "next-intl" | "i18next" = "next-intl",
  /** quiet: return warnings without printing them (re-checking existing catalog values). */
  opts: { quiet?: boolean } = {},
): ValidationResult {
  const errors: string[] = [];
  const warnings: string[] = [];

  // Empty translation for non-empty original
  if (translated.trim() === "" && original.trim() !== "") {
    errors.push(`"${key}": Translation is empty for non-empty original`);
  }

  // XSS: script tags
  if (/<script[\s>]/i.test(translated)) {
    errors.push(`"${key}": Translation contains <script> tag`);
  }

  // XSS: event handlers
  if (/\bon\w+\s*=/i.test(translated)) {
    errors.push(`"${key}": Translation contains event handler attribute`);
  }

  // next-intl compiles every message with intl-messageformat: validate with the
  // SAME parser, so anything accepted here renders — and anything that would
  // throw, drop a value, or break t.rich markup is rejected (audit BT-5).
  const originalAst = format === "next-intl" ? tryParse(original) : null;
  if (format === "next-intl" && !originalAst) {
    // The source itself isn't valid ICU (an extraction bug) — the legacy checks
    // below run, but a translation that throws at runtime is never acceptable.
    if (!tryParse(translated)) {
      errors.push(`"${key}": translation is not a valid ICU message`);
    }
  }
  if (originalAst) {
    let translatedAst: MessageFormatElement[] | null = null;
    try {
      translatedAst = parse(translated, { requiresOtherClause: true });
    } catch (e) {
      errors.push(`"${key}": translation is not a valid ICU message (${e instanceof Error ? e.message : String(e)})`);
    }
    if (translatedAst) {
      const o = shapeOf(originalAst);
      const t = shapeOf(translatedAst);
      const argProblems: string[] = [];
      for (const [name, type] of o.args) {
        if (!t.args.has(name)) argProblems.push(`missing {${name}}`);
        else if (t.args.get(name) !== type) argProblems.push(`{${name}} changed from ${TYPE_NAME[type]} to ${TYPE_NAME[t.args.get(name)!]}`);
      }
      for (const name of t.args.keys()) if (!o.args.has(name)) argProblems.push(`unexpected {${name}}`);
      // A translated select key ("active" → "activo") never matches at runtime:
      // every value would silently fall back to `other`.
      for (const [name, keys] of o.selects) {
        const got = t.selects.get(name);
        if (!got) continue; // a type change is reported above
        const lost = [...keys].filter((k) => !got.has(k));
        const added = [...got].filter((k) => !keys.has(k));
        if (lost.length > 0 || added.length > 0) {
          argProblems.push(`{${name}, select} keys changed (expected ${[...keys].join(", ")})`);
        }
      }
      if (argProblems.length > 0) {
        errors.push(`"${key}": placeholder/argument mismatch (${argProblems.join("; ")})`);
      }
      // t.rich needs exactly the original tag names (unknown → throws, missing →
      // content lost); outside choices the count must match too.
      const missingTags = [
        ...new Set([...multisetDiff(o.tags, t.tags), ...[...o.tagNames].filter((n) => !t.tagNames.has(n))]),
      ];
      const extraTags = [
        ...new Set([...multisetDiff(t.tags, o.tags), ...[...t.tagNames].filter((n) => !o.tagNames.has(n))]),
      ];
      if (missingTags.length > 0 || extraTags.length > 0) {
        const parts: string[] = [];
        if (missingTags.length > 0) parts.push(`missing <${missingTags.join(">, <")}>`);
        if (extraTags.length > 0) parts.push(`unexpected <${extraTags.join(">, <")}>`);
        errors.push(`"${key}": markup tags changed (${parts.join("; ")})`);
      }
      // A self-closing tag (<br/>) isn't ICU markup — it renders as literal text.
      const selfClosing = /<[a-zA-Z][\w-]*\s*\/>/;
      if (selfClosing.test(translated) && !selfClosing.test(original)) {
        warnings.push(`"${key}": translation adds a self-closing tag (e.g. <br/>), which next-intl renders as literal text`);
      }
      // E2-7: a missing CLDR category falls back to \`other\` at runtime — a
      // grammar imperfection for some counts, never a crash. Warn; never drop
      // the string (rejecting left es/de with NO plural translation at all).
      if (targetLocale) {
        for (const [name, cats] of t.plurals) {
          // `=1` covers `one` in locales where `one` means exactly 1 (de, es,
          // en…) — not in fr, where `one` also covers 0 (R4 review).
          // An exact `=N` form covers a category that means exactly N (en/de/es
          // `one` = 1, ar `zero` = 0) — not fr's one (0 and 1) or lv's zero.
          const exact = new Set([...cats].filter((k) => /^=\d+$/.test(k)).map((k) => Number(k.slice(1))));
          const covered = (c: string) => cats.has(c) || exactCovers(targetLocale, c, exact);
          const missing = reachableCategories(targetLocale).filter((c) => !covered(c));
          if (missing.length > 0) {
            warnings.push(
              `"${key}": plural {${name}} has no ${targetLocale} "${missing.join('", "')}" form (falls back to "other")`,
            );
          }
        }
      }
    }
  } else {
    // Placeholder/argument preservation — a mismatch (dropped OR added) is an
    // ERROR: it silently breaks interpolation in the translated locale. We compare
    // the MULTISET of TOP-LEVEL argument names, so reordering is allowed and ICU
    // constructs like `{count, plural, one {# item} other {# items}}` compare on
    // their argument (`count`), not on the sub-messages a translator must change.
    const originalArgs = parsePlaceholders(original);
    const translatedArgs = parsePlaceholders(translated);
    const missing = multisetDiff(originalArgs.args, translatedArgs.args);
    const extra = multisetDiff(translatedArgs.args, originalArgs.args);
    if (missing.length > 0 || extra.length > 0) {
      const parts: string[] = [];
      if (missing.length > 0) parts.push(`missing ${missing.join(", ")}`);
      if (extra.length > 0) parts.push(`unexpected ${extra.join(", ")}`);
      errors.push(`"${key}": placeholder/argument mismatch (${parts.join("; ")})`);
    }

    // Misnested or unbalanced braces would corrupt the catalog / interpolation.
    if (!translatedArgs.balanced) {
      errors.push(`"${key}": unbalanced or misnested braces in translation`);
    }

    // ICU plural category coverage: when the ORIGINAL is a plural, the translation
    // must carry every CLDR cardinal category the target locale requires (Arabic
    // has 6, Japanese 1). A missing category renders wrong for some counts — the
    // whole point of F7 — so it's an error, not a warning.
    if (targetLocale) {
      const originalCats = pluralCategories(original);
      if (originalCats) {
        const translatedCats = pluralCategories(translated);
        if (!translatedCats) {
          errors.push(
            `"${key}": plural message lost its {count, plural, …} structure in translation`,
          );
        } else if (format === "i18next" && !toI18nextPluralEntries(translated, targetLocale)) {
          // i18next stores a plural as key_one/key_other …: the translation must be
          // ONE whole-message plural on {count} with an `other` form (R14 review).
          errors.push(`"${key}": plural translation can't be stored as i18next plural forms (it must be one {count, plural, …} message with an "other" form)`);
        } else {
          // Only forms some realistic count reaches; an exact `=N` covers a
          // category meaning exactly N — the same rules as the ICU path.
          const exact = new Set([...translated.matchAll(/(?:^|[\s,])=(\d+)\s*\{/g)].map((m) => Number(m[1])));
          const missingCats = reachableCategories(targetLocale).filter(
            (c) => !translatedCats.has(c) && !exactCovers(targetLocale, c, exact),
          );
          if (missingCats.length > 0) {
            warnings.push(
              `"${key}": plural translation missing ${targetLocale} categor${
                missingCats.length > 1 ? "ies" : "y"
              }: ${missingCats.join(", ")}`,
            );
          }
        }
      }
    }

    // New HTML tags that weren't in original
    const originalTags = (original.match(/<[a-zA-Z][^>]*>/g) || []).map(
      (t) => t.split(/[\s>]/)[0],
    );
    const translatedTags = (translated.match(/<[a-zA-Z][^>]*>/g) || []).map(
      (t) => t.split(/[\s>]/)[0],
    );
    const newTags = translatedTags.filter((t) => !originalTags.includes(t));
    if (newTags.length > 0) {
      warnings.push(
        `"${key}": Translation introduced new HTML tags: ${newTags.join(", ")}`,
      );
    }

  }

  // A LITERAL `one` form ("Одно сообщение") where the locale's `one` also
  // covers 21, 31 … (ru, uk, hr) or 0 (fr) reads "one" for those counts — real
  // model output (R14). Both formats; the i18next writer avoids using it.
  if (targetLocale && PLURAL_HEADER.test(original)) {
    const split = splitPlural(translated);
    const one = split?.arms.get("one");
    // Numbers the literal form would really be shown for: not those an exact
    // `=N` form catches, nor 0 where the i18next writer routes it to `_zero`.
    const exact = new Set([...(split?.arms.keys() ?? [])].filter((k) => /^=\d+$/.test(k)).map((k) => Number(k.slice(1))));
    const members = oneMembers(targetLocale);
    const zeroRouted = format === "i18next" && members.every((n) => n <= 1);
    const others = members.filter((n) => n !== 1 && !exact.has(n) && !(zeroRouted && n === 0));
    const showsCount = one !== undefined && (one.includes("#") || one.includes(`{${split!.arg}}`));
    if (one !== undefined && !showsCount && others.length > 0) {
      warnings.push(
        `"${key}": the "one" form has no # — in ${targetLocale} it is also used for ${others.slice(0, 3).join(", ")}${others.length > 3 ? " …" : ""}, which would read as one; write it with #`,
      );
    }
    // i18next: every value must survive in every form (next-intl's ICU check
    // above covers its path); a dropped or renamed {name} renders literally.
    if (format === "i18next" && split) {
      const names = (m: string) => new Set([...m.matchAll(/\{([A-Za-z0-9_]+)\}/g)].map((x) => x[1]).filter((n) => n !== split.arg));
      const orig = splitPlural(original)?.arms ?? new Map<string, string>();
      const want = new Set([...orig.values()].flatMap((t) => [...names(t)]));
      for (const [sel, text] of split.arms) {
        const got = names(text);
        const extra = [...got].filter((n) => !want.has(n));
        // The matching original form: same selector, =1 for `one`, =0 for
        // `zero`, else `other` — its values must all still be there.
        const ref = orig.get(sel) ?? (sel === "one" ? orig.get("=1") : sel === "zero" ? orig.get("=0") : undefined) ?? orig.get("other") ?? "";
        const missing = [...names(ref)].filter((n) => !got.has(n));
        if (extra.length > 0 || missing.length > 0) {
          errors.push(
            `"${key}": plural form "${sel}" ${extra.length > 0 ? `has unknown {${extra.join("}, {")}}` : `lost {${missing.join("}, {")}}`}`,
          );
          break;
        }
      }
    }
  }

  // Suspiciously long translation
  if (translated.length > original.length * 5 && original.length > 10) {
    warnings.push(
      `"${key}": Translation is ${translated.length} chars vs original ${original.length} chars`,
    );
  }

  // Log warnings
  if (!opts.quiet) {
    for (const w of warnings) {
      logger.warn(w);
    }
  }

  return { valid: errors.length === 0, errors, warnings };
}

/**
 * Extract the TOP-LEVEL interpolation argument names from a message, tracking
 * brace depth so nested ICU sub-messages are not mistaken for arguments. Also
 * reports whether braces are balanced and well-nested. Examples:
 *   "Hi {name}"                                   -> { args: ["name"] }
 *   "{a}{b}"                                       -> { args: ["a","b"] }
 *   "{count, plural, one {# item} other {# x}}"    -> { args: ["count"] }
 *   "}name{"                                        -> balanced: false
 */
function parsePlaceholders(s: string): { args: string[]; balanced: boolean } {
  const args: string[] = [];
  let depth = 0;
  let topStart = -1;
  let balanced = true;

  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (ch === "{") {
      if (depth === 0) topStart = i;
      depth++;
    } else if (ch === "}") {
      depth--;
      if (depth < 0) {
        balanced = false;
        depth = 0;
      } else if (depth === 0 && topStart >= 0) {
        const inner = s.slice(topStart + 1, i);
        const comma = inner.indexOf(",");
        args.push((comma >= 0 ? inner.slice(0, comma) : inner).trim());
        topStart = -1;
      }
    }
  }
  if (depth !== 0) balanced = false;
  return { args, balanced };
}

const PLURAL_HEADER = /\{\s*[A-Za-z0-9_]+\s*,\s*plural\s*,/;
const CLDR_CATEGORIES = new Set(["zero", "one", "two", "few", "many", "other"]);

/**
 * The set of CLDR keyword plural categories (zero/one/two/few/many/other) present
 * in an ICU plural message, or null when the message has no `{arg, plural, …}`.
 * Depth-aware: selectors are parsed at the plural body's top level, so a category
 * keyword appearing inside a sub-message's TEXT is not miscounted. Explicit `=N`
 * selectors are ignored (extras, not CLDR categories).
 */
function pluralCategories(message: string): Set<string> | null {
  const h = PLURAL_HEADER.exec(message);
  if (!h) return null;
  const cats = new Set<string>();
  let i = h.index + h[0].length; // just past `{arg, plural,`
  for (;;) {
    while (i < message.length && /\s/.test(message[i])) i++;
    if (i >= message.length || message[i] === "}") break; // end of the plural
    const start = i;
    while (i < message.length && !/[\s{]/.test(message[i])) i++;
    const selector = message.slice(start, i).trim();
    while (i < message.length && /\s/.test(message[i])) i++;
    if (message[i] !== "{") break; // malformed → stop scanning
    let depth = 0;
    do {
      if (message[i] === "{") depth++;
      else if (message[i] === "}") depth--;
      i++;
    } while (i < message.length && depth > 0);
    if (CLDR_CATEGORIES.has(selector)) cats.add(selector);
  }
  return cats;
}

/** Elements of `a` not covered by `b`, respecting multiplicity. */
function multisetDiff(a: string[], b: string[]): string[] {
  const counts = new Map<string, number>();
  for (const x of b) counts.set(x, (counts.get(x) ?? 0) + 1);
  const out: string[] = [];
  for (const x of a) {
    const c = counts.get(x) ?? 0;
    if (c > 0) counts.set(x, c - 1);
    else out.push(x);
  }
  return out;
}

const TYPE_NAME: Record<number, string> = {
  [TYPE.argument]: "argument",
  [TYPE.number]: "number",
  [TYPE.date]: "date",
  [TYPE.time]: "time",
  [TYPE.select]: "select",
  [TYPE.plural]: "plural",
};

function tryParse(message: string): MessageFormatElement[] | null {
  try {
    return parse(message);
  } catch {
    return null; // original isn't ICU-valid → fall back to the legacy checks
  }
}

interface MessageShape {
  /** argument name -> element type (argument / number / plural / select …). */
  args: Map<string, number>;
  /** markup tag names OUTSIDE plural/select branches, with multiplicity. */
  tags: string[];
  /** every distinct tag name, incl. inside branches (whose count varies by locale). */
  tagNames: Set<string>;
  /** plural argument name -> the selectors present (CLDR keywords and `=N`). */
  plurals: Map<string, Set<string>>;
  /** select argument name -> its keys (must survive translation verbatim). */
  selects: Map<string, Set<string>>;
}

/** Walk a parsed message (incl. plural/select options and tag children). */
function shapeOf(
  els: MessageFormatElement[],
  shape: MessageShape = { args: new Map(), tags: [], tagNames: new Set(), plurals: new Map(), selects: new Map() },
  inChoice = false,
): MessageShape {
  for (const el of els) {
    switch (el.type) {
      case TYPE.argument:
      case TYPE.number:
      case TYPE.date:
      case TYPE.time:
        // First (outermost) sight wins: `{count}` nested inside a plural branch
        // must not overwrite the plural's type (R4 review).
        if (!shape.args.has(el.value)) shape.args.set(el.value, el.type);
        break;
      case TYPE.select:
      case TYPE.plural: {
        if (!shape.args.has(el.value)) shape.args.set(el.value, el.type);
        if (el.type === TYPE.plural) {
          const cats = shape.plurals.get(el.value) ?? new Set<string>();
          for (const sel of Object.keys(el.options)) cats.add(sel);
          shape.plurals.set(el.value, cats);
        } else {
          const keys = shape.selects.get(el.value) ?? new Set<string>();
          for (const k of Object.keys(el.options)) keys.add(k);
          shape.selects.set(el.value, keys);
        }
        // A branch's markup repeats once per branch, and a locale's branch count
        // differs (ja: other only; ar: six) — so only tag NAMES compare there.
        for (const opt of Object.values(el.options)) shapeOf(opt.value, shape, true);
        break;
      }
      case TYPE.tag:
        if (!inChoice) shape.tags.push(el.value);
        shape.tagNames.add(el.value);
        shapeOf(el.children, shape, inChoice);
        break;
      default:
        break;
    }
  }
  return shape;
}

function requiredCategories(locale: string): readonly string[] {
  try {
    return new Intl.PluralRules(locale).resolvedOptions().pluralCategories;
  } catch {
    return []; // unknown locale → skip the category check rather than throw
  }
}

