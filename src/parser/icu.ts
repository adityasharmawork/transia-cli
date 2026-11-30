/**
 * ICU MessageFormat escaping for the messages Transia writes to next-intl
 * catalogs (audit BP-5/BP-6, R4). next-intl compiles every message with
 * intl-messageformat, whose apostrophe rule is ICU's DOUBLE_OPTIONAL:
 *   - `'` quotes literal text ONLY when it is followed by a syntax character,
 *     so "We'll" is fine as-is — but "Delete '{name}'" swallows the placeholder;
 *   - a literal `{`, `}` or `<` is syntax (argument / tag) and must be quoted,
 *     or the message throws (MALFORMED_ARGUMENT / UNCLOSED_TAG) at runtime.
 *
 * `escapeIcuText` escapes one LITERAL text segment so it renders verbatim:
 * runs of syntax characters become one quoted run (`'{}'`, never `'{''}'`, which
 * would render `{'}`) that also absorbs adjacent apostrophes; an apostrophe is
 * doubled only when the NEXT character of the final message would make it open a
 * quote — a trigger in the text, or the syntax that follows the segment
 * (`ctx.after`). The parser only looks forward, so what PRECEDES an apostrophe
 * never matters: "{name}'s" stays as-is. Ordinary apostrophes stay as they are,
 * so existing keys don't change. Fuzz-verified against
 * @formatjs/icu-messageformat-parser in tests.
 */
export interface IcuEscapeContext {
  /**
   * Something follows this segment in the final message — a placeholder, a tag,
   * a plural branch's closing `}`, the pound `#`. An apostrophe at the segment's
   * END then needs doubling, since the character after it is syntax.
   */
  after?: boolean;
  /** Extra syntax characters for this context — `#` inside a plural sub-message. */
  extra?: string;
}

/**
 * After an apostrophe, these characters make it OPEN a quote (the parser looks
 * only FORWARD), so such an apostrophe must be doubled to stay literal. Includes
 * `>` and `|` (verified with the runtime parser) and `'` itself.
 */
const QUOTE_TRIGGERS = "{}<>|#'";

export function escapeIcuText(s: string, ctx: IcuEscapeContext = {}): string {
  const specials = "{}<" + (ctx.extra ?? "");
  const isSpecial = (c: string) => specials.includes(c);
  let out = "";
  for (let i = 0; i < s.length; ) {
    const c = s[i];
    if (isSpecial(c)) {
      // One quoted run that also ABSORBS adjacent apostrophes (doubled inside the
      // quote), so a closing quote can never re-pair with a following apostrophe.
      out += "'";
      while (i < s.length && (isSpecial(s[i]) || s[i] === "'")) {
        out += s[i] === "'" ? "''" : s[i];
        i++;
      }
      out += "'";
      continue;
    }
    if (c === "'") {
      const next = i === s.length - 1 ? (ctx.after ? "{" : undefined) : s[i + 1];
      out += next !== undefined && QUOTE_TRIGGERS.includes(next) ? "''" : "'";
      i++;
      continue;
    }
    out += c;
    i++;
  }
  return out;
}

/**
 * A valid ICU argument name for an interpolation (`{$total}` is
 * MALFORMED_ARGUMENT). Keeps letters, digits and `_`; falls back to "value".
 */
export function icuArgName(base: string): string {
  const cleaned = base.replace(/[^\p{L}\p{N}_]/gu, "");
  if (!cleaned) return "value";
  return /^\p{N}/u.test(cleaned) ? `v${cleaned}` : cleaned;
}
