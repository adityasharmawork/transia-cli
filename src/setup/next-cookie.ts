/**
 * Generators and transforms for next-intl "cookie mode" (no i18n routing,
 * no prefix middleware). The locale is read from a cookie on the server, so
 * pages do NOT need to move under app/[locale]/ — which is what made the old
 * prefix-middleware setup 404 every route.
 */

import { parse } from "@babel/parser";
import { createRequire } from "node:module";
import { buildEdit, type Insertion, type Edit } from "../transform/safe-write.js";
import { planImports } from "../transform/hooks.js";

const require = createRequire(import.meta.url);
const traverse = require("@babel/traverse").default ?? require("@babel/traverse");

const COOKIE_NAME = "NEXT_LOCALE";

/** Source for `i18n/request.ts` — reads the locale from a cookie. */
export function cookieRequestConfig(
  _sourceLocale: string,
  _locales: string[],
  messagesRelDir: string,
): string {
  return `import { getRequestConfig } from "next-intl/server";
import { cookies } from "next/headers";
import { locales, defaultLocale } from "./locales";

// Cookie mode: the active locale comes from the "${COOKIE_NAME}" cookie (set by
// the language switcher), not from a URL prefix — so no middleware is needed.
export default getRequestConfig(async () => {
  const store = await cookies();
  const cookieLocale = store.get("${COOKIE_NAME}")?.value;
  const locale =
    cookieLocale && locales.includes(cookieLocale) ? cookieLocale : defaultLocale;

  return {
    locale,
    messages: (await import(\`../${messagesRelDir}/\${locale}.json\`)).default,
  };
});
`;
}

/** Source for `i18n/locales.ts` (untyped `.js` for a JavaScript project — C3-4). */
export function localesModule(sourceLocale: string, locales: string[], typescript = true): string {
  const list = locales.map((l) => `"${l}"`).join(", ");
  return `export const locales${typescript ? ": string[]" : ""} = [${list}];
export const defaultLocale = "${sourceLocale}";
`;
}

export type LayoutWrapResult =
  | { output: string; wrapped: true }
  | { wrapped: false; reason: string };

function parseModule(source: string) {
  return parse(source, {
    sourceType: "module",
    plugins: ["jsx", "typescript", "decorators-legacy"],
    errorRecovery: true,
  });
}

/**
 * Safely wrap a Next.js App Router root layout for next-intl cookie mode:
 * make the component async, read `getLocale()`/`getMessages()`, set
 * `<html lang={locale}>`, and wrap the <body> children in
 * <NextIntlClientProvider>. Edits are surgical (magic-string) and the result is
 * re-parsed; any unexpected shape returns `wrapped:false` so the caller can
 * print a manual snippet instead of risking the user's file.
 */
export function wrapLayoutForNextIntl(source: string): LayoutWrapResult {
  if (source.includes("NextIntlClientProvider")) {
    return { wrapped: false, reason: "layout already uses NextIntlClientProvider" };
  }

  let ast;
  try {
    ast = parseModule(source);
  } catch {
    return { wrapped: false, reason: "could not parse the layout file" };
  }

  // A "use client" layout can't call server-only getLocale()/getMessages(), and
  // an async client component is invalid — refuse rather than produce code that
  // parses but is broken. The root layout should stay a server component.
  const directives = (ast.program as any).directives ?? [];
  if (directives.some((d: any) => d.value?.value === "use client")) {
    return {
      wrapped: false,
      reason:
        'the root layout is a "use client" component; keep it a server component so getLocale()/getMessages() work, then wrap <body> manually',
    };
  }

  // Locate the default-exported component function.
  let fnNode: any = null;
  traverse(ast, {
    ExportDefaultDeclaration(path: any) {
      const d = path.node.declaration;
      if (d?.type === "FunctionDeclaration") {
        fnNode = d;
      } else if (d?.type === "Identifier") {
        const binding = path.scope.getBinding(d.name);
        const n = binding?.path?.node;
        if (n?.type === "FunctionDeclaration") fnNode = n;
        else if (
          n?.type === "VariableDeclarator" &&
          (n.init?.type === "ArrowFunctionExpression" ||
            n.init?.type === "FunctionExpression")
        ) {
          fnNode = n.init;
        }
      }
    },
  });
  if (!fnNode) return { wrapped: false, reason: "no default-exported layout function found" };
  if (fnNode.body?.type !== "BlockStatement") {
    return { wrapped: false, reason: "layout body is not a block statement" };
  }

  // Find <html> and <body> inside that component.
  let htmlOpen: any = null;
  let bodyEl: any = null;
  let htmlCount = 0;
  let bodyCount = 0;
  traverse(ast, {
    JSXElement(path: any) {
      if (path.node.start < fnNode.start || path.node.end > fnNode.end) return;
      const name = path.node.openingElement?.name;
      const tag = name?.type === "JSXIdentifier" ? name.name : null;
      if (tag === "html") {
        htmlOpen = path.node.openingElement;
        htmlCount++;
      }
      if (tag === "body") {
        bodyEl = path.node;
        bodyCount++;
      }
    },
  });
  // Multiple <html>/<body> means conditional branches (e.g. a maintenance
  // layout). A last-write-wins edit would transform only one branch and leave
  // the others broken, so refuse and let the caller print a manual snippet.
  if (htmlCount > 1 || bodyCount > 1) {
    return {
      wrapped: false,
      reason:
        "layout renders multiple <html>/<body> elements (conditional layout); wrap it manually",
    };
  }
  if (!htmlOpen || !bodyEl) {
    return { wrapped: false, reason: "layout does not render <html> and <body>" };
  }
  if (!bodyEl.closingElement) {
    return { wrapped: false, reason: "<body> is self-closing" };
  }

  const insertions: Insertion[] = [];
  const edits: Edit[] = [];

  // Make the component async.
  if (!fnNode.async) insertions.push({ pos: fnNode.start, text: "async " });

  // Read locale + messages at the top of the body.
  insertions.push({
    pos: fnNode.body.start + 1,
    text: "\n  const locale = await getLocale();\n  const messages = await getMessages();",
  });

  // Set <html lang={locale}> (replace an existing lang, else add one).
  const langAttr = htmlOpen.attributes?.find(
    (a: any) => a.type === "JSXAttribute" && a.name?.name === "lang",
  );
  if (langAttr) {
    edits.push({ start: langAttr.start, end: langAttr.end, replacement: "lang={locale}" });
  } else {
    insertions.push({ pos: htmlOpen.end - 1, text: " lang={locale}" });
  }
  // …and <html dir> from the locale (replace a hard-coded one).
  const dirAttr = htmlOpen.attributes?.find(
    (a: any) => a.type === "JSXAttribute" && a.name?.name === "dir",
  );
  if (!dirAttr) {
    insertions.push({ pos: htmlOpen.end - 1, text: ` ${HTML_DIR_ATTR}` });
  } else if (isHardCodedDir(dirAttr)) {
    edits.push({ start: dirAttr.start, end: dirAttr.end, replacement: HTML_DIR_ATTR });
  }

  // Wrap the <body> children in the provider.
  insertions.push({
    pos: bodyEl.openingElement.end,
    text: "<NextIntlClientProvider messages={messages}>",
  });
  insertions.push({
    pos: bodyEl.closingElement.start,
    text: "</NextIntlClientProvider>",
  });

  // Add imports (below any directive/existing imports).
  insertions.push(
    ...planImports(source, [
      { module: "next-intl", name: "NextIntlClientProvider" },
      { module: "next-intl/server", name: "getLocale" },
      { module: "next-intl/server", name: "getMessages" },
    ]),
  );

  let output: string;
  try {
    output = buildEdit(source, edits, insertions);
  } catch {
    return { wrapped: false, reason: "could not build the layout transform (overlap)" };
  }

  try {
    parse(output, { sourceType: "module", plugins: ["jsx", "typescript", "decorators-legacy"] });
  } catch {
    return { wrapped: false, reason: "transform produced invalid output" };
  }

  return { output, wrapped: true };
}

/** A function-form config (`phase => config`) that next-intl's withNextIntl
 * can't wrap — it reads its argument as a config object, not a factory. */
function isFunctionNode(node: any): boolean {
  return (
    node?.type === "ArrowFunctionExpression" ||
    node?.type === "FunctionExpression" ||
    node?.type === "FunctionDeclaration"
  );
}

/** True when an identifier's binding resolves to a function — so a default
 * export (or module.exports) of that identifier is really a function config. */
function bindingIsFunction(node: any): boolean {
  if (!node) return false;
  if (node.type === "FunctionDeclaration") return true;
  if (node.type === "VariableDeclarator") return isFunctionNode(node.init);
  return false;
}

/** Peel TS-only wrapper expressions (`as`, `satisfies`, `!`, parens) so we can
 * classify the value underneath — e.g. `(phase => cfg) satisfies NextConfig`
 * is still a function config, hidden one `.expression` below. */
function unwrapTs(node: any): any {
  let n = node;
  while (
    n &&
    (n.type === "TSAsExpression" ||
      n.type === "TSSatisfiesExpression" ||
      n.type === "TSNonNullExpression" ||
      n.type === "ParenthesizedExpression")
  ) {
    n = n.expression;
  }
  return n;
}

/**
 * Add the next-intl plugin to a next.config file so it loads i18n/request.ts.
 * Wraps the default export (ESM) or module.exports (CJS) in
 * `withNextIntl(...)`. Idempotent; returns `changed:false` for a shape it can't
 * confidently rewrite — including a function-form config (`phase => config`),
 * which next-intl can't wrap — so the caller can print manual instructions.
 */
/**
 * `<html dir>` from the active locale (audit E2-8): setup only set `lang`, so
 * Arabic/Hebrew/Persian/Urdu pages rendered left-to-right. Decided by the
 * locale's SCRIPT (likely-subtags maximization), so ku-Arab / pa-Arab / ks / pnb
 * are RTL and sd-Deva is LTR — a language list gets those wrong. Inline (no
 * import, works with any path aliases); an invalid tag falls back to "ltr".
 */
export const HTML_DIR_ATTR =
  'dir={(() => { try { return ["Arab", "Hebr", "Thaa", "Syrc", "Adlm", "Nkoo", "Rohg", "Mand", "Samr"].includes(new Intl.Locale(locale).maximize().script ?? "") ? "rtl" : "ltr"; } catch { return "ltr"; } })()}';

/** Replace a HARD-CODED dir (dir="ltr"); a computed dir={…} is the user's — keep it. */
export function isHardCodedDir(attr: any): boolean {
  return attr?.value?.type === "StringLiteral";
}

export function addNextIntlPlugin(
  source: string,
  /** The request config next-intl should load (`./i18n/request.js` in a JS project). */
  requestPath = "./i18n/request.ts",
): {
  output: string;
  changed: boolean;
  alreadyInstalled: boolean;
} {
  let ast;
  try {
    ast = parseModule(source);
  } catch {
    return { output: source, changed: false, alreadyInstalled: false };
  }

  // Idempotency by AST, not substring: a real prior run leaves an
  // `import ... from "next-intl/plugin"` (or a `require("next-intl/plugin")`).
  // A comment or string that merely names the module must NOT count, or setup
  // would silently no-op on a config that only mentions it.
  let alreadyInstalled = false;
  traverse(ast, {
    ImportDeclaration(path: any) {
      if (path.node.source?.value === "next-intl/plugin") alreadyInstalled = true;
    },
    CallExpression(path: any) {
      const callee = path.node.callee;
      const arg0 = path.node.arguments?.[0];
      if (
        callee?.type === "Identifier" &&
        callee.name === "require" &&
        arg0?.type === "StringLiteral" &&
        arg0.value === "next-intl/plugin"
      ) {
        alreadyInstalled = true;
      }
    },
  });
  if (alreadyInstalled) return { output: source, changed: false, alreadyInstalled: true };

  let statementStart: number | null = null;
  let declStart: number | null = null;
  let declEnd: number | null = null;
  // `module.exports = …` in a file with no import/export is CommonJS: an ESM
  // `import` there makes Node throw "module is not defined in ES module scope"
  // and breaks next dev/build (audit BS-3).
  let viaModuleExports = false;
  // A function-form config can't be wrapped by withNextIntl — refuse it.
  let functionForm = false;

  traverse(ast, {
    ExportDefaultDeclaration(path: any) {
      if (statementStart !== null || functionForm) return;
      const d = path.node.declaration;
      if (d?.start == null || d?.end == null) return;
      const inner = unwrapTs(d);
      if (
        isFunctionNode(inner) ||
        (inner?.type === "Identifier" &&
          bindingIsFunction(path.scope.getBinding(inner.name)?.path?.node))
      ) {
        functionForm = true;
        return;
      }
      statementStart = path.node.start;
      declStart = d.start;
      declEnd = d.end;
    },
    AssignmentExpression(path: any) {
      if (statementStart !== null || functionForm) return;
      const l = path.node.left;
      if (
        l?.type === "MemberExpression" &&
        l.object?.type === "Identifier" &&
        l.object.name === "module" &&
        l.property?.type === "Identifier" &&
        l.property.name === "exports"
      ) {
        const r = path.node.right;
        if (r?.start == null || r?.end == null) return;
        const innerR = unwrapTs(r);
        if (
          isFunctionNode(innerR) ||
          (innerR?.type === "Identifier" &&
            bindingIsFunction(path.scope.getBinding(innerR.name)?.path?.node))
        ) {
          functionForm = true;
          return;
        }
        statementStart = path.parentPath?.node?.start ?? path.node.start;
        declStart = r.start;
        declEnd = r.end;
        viaModuleExports = true;
      }
    },
  });

  if (functionForm) return { output: source, changed: false, alreadyInstalled: false };
  if (statementStart === null || declStart === null || declEnd === null) {
    return { output: source, changed: false, alreadyInstalled: false };
  }

  const directivesEnd =
    ((ast.program as any).directives ?? []).reduce(
      (m: number, d: any) => Math.max(m, d.end ?? 0),
      0,
    ) || 0;

  const hasEsmSyntax = ast.program.body.some(
    (n: any) =>
      n.type === "ImportDeclaration" ||
      n.type === "ExportDefaultDeclaration" ||
      n.type === "ExportNamedDeclaration" ||
      n.type === "ExportAllDeclaration",
  );
  const pluginImport =
    viaModuleExports && !hasEsmSyntax
      ? `const createNextIntlPlugin = require("next-intl/plugin");\n`
      : `import createNextIntlPlugin from "next-intl/plugin";\n`;
  const insertions: Insertion[] = [
    { pos: directivesEnd, text: pluginImport },
    {
      pos: statementStart,
      text: `const withNextIntl = createNextIntlPlugin(${JSON.stringify(requestPath)});\n\n`,
    },
    { pos: declStart, text: "withNextIntl(" },
    { pos: declEnd, text: ")" },
  ];

  let output: string;
  try {
    output = buildEdit(source, [], insertions);
  } catch {
    return { output: source, changed: false, alreadyInstalled: false };
  }
  try {
    parse(output, { sourceType: "module", plugins: ["jsx", "typescript", "decorators-legacy"] });
  } catch {
    return { output: source, changed: false, alreadyInstalled: false };
  }
  return { output, changed: true, alreadyInstalled: false };
}
