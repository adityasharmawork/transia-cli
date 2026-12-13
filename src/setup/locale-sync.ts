import { parse } from "@babel/parser";

/**
 * Keep the locale list in setup's generated files (`i18n/locales.*`,
 * `i18n/routing.*`, the language switcher) in step with transia.config.json.
 * Those files are written once and may be customised, so only the `locales`
 * ARRAY is rewritten — everything else is kept byte-for-byte (audit C3-10).
 */

interface LocaleArray {
  start: number;
  end: number;
  values: string[];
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
    found.push({ start: arr.start, end: arr.end, values: arr.elements.map((e: any) => e.value) });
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
 * Rewrite the `locales` array to `locales` (in order). `changed: false` when it
 * already matches; null when the array can't be located unambiguously.
 */
export function syncLocaleArray(
  source: string,
  locales: string[],
): { output: string; changed: boolean } | null {
  const arr = findLocaleArray(source);
  if (!arr) return null;
  if (arr.values.length === locales.length && arr.values.every((v, i) => v === locales[i])) {
    return { output: source, changed: false };
  }
  const list = `[${locales.map((l) => JSON.stringify(l)).join(", ")}]`;
  return { output: source.slice(0, arr.start) + list + source.slice(arr.end), changed: true };
}
