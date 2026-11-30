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
 * would render `{'}`), and an apostrophe is doubled only where it could open or
 * close a quote — next to a syntax character, next to another apostrophe, or at
 * a segment edge that touches a placeholder / tag (`ctx.before` / `ctx.after`).
 * Ordinary apostrophes stay as they are, so the keys of existing strings don't
 * change. Verified against @formatjs/icu-messageformat-parser in tests.
 */
export interface IcuEscapeContext {
  /** The segment is immediately preceded by a placeholder / tag (`}` or `>`). */
  before?: boolean;
  /** The segment is immediately followed by a placeholder / tag (`{` or `<`). */
  after?: boolean;
  /** Extra syntax characters for this context — `#` inside a plural sub-message. */
  extra?: string;
}

export function escapeIcuText(s: string, ctx: IcuEscapeContext = {}): string {
  const specials = "{}<" + (ctx.extra ?? "");
  const isSpecial = (c: string | undefined) => c !== undefined && specials.includes(c);
  let out = "";
  for (let i = 0; i < s.length; ) {
    const c = s[i];
    if (isSpecial(c)) {
      let j = i;
      while (j < s.length && isSpecial(s[j])) j++;
      out += `'${s.slice(i, j)}'`;
      i = j;
      continue;
    }
    if (c === "'") {
      const prev = i === 0 ? (ctx.before ? "{" : undefined) : s[i - 1];
      const next = i === s.length - 1 ? (ctx.after ? "{" : undefined) : s[i + 1];
      const risky = isSpecial(prev) || isSpecial(next) || next === "'" || prev === "'";
      out += risky ? "''" : "'";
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
