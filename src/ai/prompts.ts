export interface PromptContext {
  sourceLocale: string;
  targetLocale: string;
  strings: Array<{ key: string; original: string; context?: string | null }>;
  /** Preferred translations for specific source terms (brand/product vocab). */
  glossary?: Record<string, string>;
  /** Terms to keep verbatim in every locale (brand names, code tokens). */
  doNotTranslate?: string[];
  /** Tone/register for the translation. */
  formality?: "formal" | "informal" | "neutral";
  /** Catalog format; the ICU quoting rule applies to next-intl only. Default next-intl. */
  format?: "next-intl" | "i18next";
}

const FORMALITY_INSTRUCTION: Record<NonNullable<PromptContext["formality"]>, string> = {
  formal:
    "Use a formal register throughout (e.g. usted in Spanish, Sie in German, vous in French).",
  informal:
    "Use an informal, friendly register throughout (e.g. tú in Spanish, du in German, tu in French).",
  neutral: "Use a neutral register that is neither overly formal nor casual.",
};

export function buildTranslationPrompt(ctx: PromptContext): {
  system: string;
  user: string;
} {
  const sections: string[] = [];

  const contextEntries = ctx.strings.filter((s) => s.context);
  if (contextEntries.length > 0) {
    sections.push(
      "Additional context for specific strings:\n" +
        contextEntries.map((s) => `- "${s.key}": ${s.context}`).join("\n"),
    );
  }

  const glossaryEntries = Object.entries(ctx.glossary ?? {});
  if (glossaryEntries.length > 0) {
    sections.push(
      "Glossary — use these EXACT translations for these terms, consistently wherever they appear:\n" +
        glossaryEntries.map(([from, to]) => `- "${from}" → "${to}"`).join("\n"),
    );
  }

  if (ctx.doNotTranslate && ctx.doNotTranslate.length > 0) {
    sections.push(
      "Do NOT translate these terms — keep them verbatim (unchanged) in every language:\n" +
        ctx.doNotTranslate.map((t) => `- ${t}`).join("\n"),
    );
  }

  if (ctx.formality) {
    sections.push(FORMALITY_INSTRUCTION[ctx.formality]);
  }

  const extras = sections.length > 0 ? "\n\n" + sections.join("\n\n") : "";

  // When an explicit register is configured below, don't also tell the model to
  // "match the original's formality" — that would contradict the instruction.
  const toneRule = ctx.formality
    ? "- Maintain the same tone as the original"
    : "- Maintain the same tone and formality level as the original";

  // next-intl compiles messages as ICU; i18next text is literal (no quoting rule).
  const icuRule =
    ctx.format === "i18next"
      ? ""
      : "- Messages use ICU MessageFormat: text wrapped in straight apostrophes such as '{' or '<' is escaped literal text — keep those quoted segments exactly as they are. Never put a straight apostrophe (') directly before or after a {placeholder} or a <tag>: it would hide the placeholder. For elision before a placeholder (French l’{item}, Italian dell’{name}) use the typographic apostrophe ’ (U+2019) instead\n";

  const system = `You are a professional translator specializing in UI/UX content. Translate the following strings from ${ctx.sourceLocale} to ${ctx.targetLocale}.

Rules:
- Preserve all placeholders exactly as-is: {name}, {count}, etc.
- Preserve HTML tags exactly as-is
${icuRule}- For ICU plural messages like {count, plural, =1 {1 item} other {# items}}, keep the {count, plural, ...} wrapper, the # placeholder, and any exact-count case such as =1 {...} (translate its text, leave the selector as-is); then output the plural categories ${ctx.targetLocale}'s CLDR rules require (e.g. Arabic: zero, one, two, few, many, other; Russian/Polish: one, few, many, other; Japanese/Chinese: other only), writing a natural translation inside each category. Where the target language's "one" category also covers other numbers (French: 0 and 1; Russian/Ukrainian: 21, 31, …), always include a "one" category written with # in addition to any =1 case
${toneRule}
- Do NOT translate brand names, technical terms, or proper nouns
- Keep translations natural and culturally appropriate for the target locale
- Return ONLY a valid JSON object mapping each key to its translated string
- Do NOT include any explanation or markdown, only the JSON object${extras}`;

  const input: Record<string, string> = {};
  for (const s of ctx.strings) {
    input[s.key] = s.original;
  }

  const user = `Translate these strings:\n\n${JSON.stringify(input, null, 2)}`;

  return { system, user };
}
