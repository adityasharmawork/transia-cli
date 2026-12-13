import { parse } from "@babel/parser";

/**
 * Keep the locale list in setup's generated files (`i18n/locales.*`,
 * `i18n/routing.*`, the language switcher) in step with transia.config.json.
 * Those files are written once and may be customised — or are the user's own
 * (a brownfield next-intl app) — so sync only ever ADDS the config's missing
 * locales to the `locales` array, keeping existing entries, order, quotes,
 * comments and layout (audit C3-10, R11 review).
 */

interface LocaleArray {
  start: number;
  end: number;
  values: string[];
  elements: Array<{ start: number; end: number }>;
  quote: string;
}

/**
 * The single `locales` array of string literals in `source`: the initializer of
 * a `locales` variable, or the value of a `locales:` property. Null when there
 * is none, more than one, or it isn't a plain string-literal array (then the
 * caller warns instead of guessing).
 */
export function findLocaleArray(source: string): LocaleArray | null {
  let ast: any;
  try {
    ast = parse(source, { sourceType: "module", plugins: ["jsx", "typescript"] });
  } catch {
    return null;
  }
  const found: LocaleArray[] = [];
  const unwrap = (n: any): any => {
    while (n && (n.type === "TSAsExpression" || n.type === "TSSatisfiesExpression")) n = n.expression;
    return n;
  };
  const consider = (value: any) => {
    const arr = unwrap(value);
    if (arr?.type !== "ArrayExpression") return;
    if (!arr.elements.every((e: any) => e?.type === "StringLiteral")) return;
    found.push({
      start: arr.start,
      end: arr.end,
      values: arr.elements.map((e: any) => e.value),
      elements: arr.elements.map((e: any) => ({ start: e.start, end: e.end })),
      quote: arr.elements[0] ? source[arr.elements[0].start] : '"',
    });
  };
  const walk = (node: any): void => {
    if (!node || typeof node !== "object") return;
    if (Array.isArray(node)) return node.forEach(walk);
    if (node.type === "VariableDeclarator" && node.id?.type === "Identifier" && node.id.name === "locales") consider(node.init);
    if (
      (node.type === "ObjectProperty" || node.type === "Property") &&
      !node.computed &&
      ((node.key?.type === "Identifier" && node.key.name === "locales") ||
        (node.key?.type === "StringLiteral" && node.key.value === "locales"))
    ) {
      consider(node.value);
    }
    for (const k of Object.keys(node)) {
      if (k === "loc" || k === "start" || k === "end" || k === "leadingComments" || k === "trailingComments") continue;
      const v = node[k];
      if (v && typeof v === "object") walk(v);
    }
  };
  walk(ast.program);
  return found.length === 1 ? found[0] : null;
}

/**
 * Append the config locales missing from the `locales` array. `extra` lists
 * locales the file has but the config doesn't (reported, never removed).
 * `changed: false` when nothing is missing (whatever the order); null when the
 * array can't be located unambiguously.
 */
export function syncLocaleArray(
  source: string,
  locales: string[],
): { output: string; changed: boolean; extra: string[] } | null {
  const arr = findLocaleArray(source);
  if (!arr) return null;
  const missing = locales.filter((l) => !arr.values.includes(l));
  const extra = arr.values.filter((v) => !locales.includes(v));
  if (missing.length === 0) return { output: source, changed: false, extra };

  const lit = (l: string) => (arr.quote === "'" ? `'${l.replace(/'/g, "\\'")}'` : JSON.stringify(l));
  const insertAt = (pos: number, text: string) => source.slice(0, pos) + text + source.slice(pos);

  if (arr.elements.length === 0) {
    return { output: insertAt(arr.start + 1, missing.map(lit).join(", ")), changed: true, extra };
  }
  const last = arr.elements[arr.elements.length - 1];
  const lineEnd = source.indexOf("\n", last.end);
  const closeBracket = arr.end - 1;
  // Multi-line array (one element per line, `]` on its own line): add new lines
  // with the same indentation, after the last element's line (keeping its comment).
  if (lineEnd !== -1 && lineEnd < closeBracket) {
    const lineStart = source.lastIndexOf("\n", last.start) + 1;
    const indent = /^[ \t]*/.exec(source.slice(lineStart))![0];
    // Keep the file's line endings: insert before a CRLF's "\r", not between it and "\n".
    const crlf = source[lineEnd - 1] === "\r";
    const eol = crlf ? "\r\n" : "\n";
    const trailingComma = /^[ \t]*,/.test(source.slice(last.end, lineEnd));
    let out = source;
    let at = crlf ? lineEnd - 1 : lineEnd;
    if (!trailingComma) {
      out = out.slice(0, last.end) + "," + out.slice(last.end);
      at += 1;
    }
    const lines = missing.map((l, i) => indent + lit(l) + (trailingComma || i < missing.length - 1 ? "," : ""));
    out = out.slice(0, at) + eol + lines.join(eol) + out.slice(at);
    return { output: out, changed: true, extra };
  }
  // Single line: append after the last element.
  return { output: insertAt(last.end, ", " + missing.map(lit).join(", ")), changed: true, extra };
}
