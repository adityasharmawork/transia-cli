import { parse } from "@babel/parser";
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
const traverse = require("@babel/traverse").default ?? require("@babel/traverse");

export type HookFormat = "next-intl" | "i18next";

export interface HookInsertion {
  pos: number;
  text: string;
}

export interface ImportSpec {
  module: string;
  name: string;
  /** Local alias when `name` is already bound to something else in the file. */
  local?: string;
}

export interface HookPlan {
  /** Hook statements to insert (one per component needing one). */
  insertions: HookInsertion[];
  /** Imports to add (deduped), to be laid out by planImports. */
  importSpecs: ImportSpec[];
  /** componentPath -> the identifier apply must call (usually "t"). */
  tNameByComponent: Map<string, string>;
  /** componentPath -> reason; apply must NOT wrap sites in these components. */
  skippedComponents: Map<string, string>;
  /**
   * componentPath -> [start, end) of its parameter list. A site there (a default
   * value) is evaluated before the body, so a body-scoped hook can't reach it —
   * apply must skip it (R3 re-review).
   */
  paramSpanByComponent: Map<string, [number, number]>;
}

function parseSource(source: string) {
  return parse(source, {
    sourceType: "module",
    plugins: ["jsx", "typescript", "decorators-legacy"],
    errorRecovery: true,
  });
}

/** The line ending the file already uses, so inserted lines match it. */
export function detectEol(source: string): string {
  return source.includes("\r\n") ? "\r\n" : "\n";
}

/**
 * Every name bound in the function's own scope, in any nested scope inside it
 * (params, let/const/var, functions, classes, catch clauses — including
 * destructured `({ t }) =>` / `const { t } = …`), or visible from an enclosing
 * scope. Audit BA-2/BA-4: the old check saw only plain identifiers, so a
 * destructured `t` was invisible and got shadowed or redeclared.
 */
function namesTakenIn(fnPath: any): (name: string) => boolean {
  const taken = new Set<string>(Object.keys(fnPath.scope.bindings));
  fnPath.traverse({
    Scopable(p: any) {
      for (const n of Object.keys(p.scope.bindings)) taken.add(n);
    },
  });
  return (name) => taken.has(name) || fnPath.scope.parent?.hasBinding(name) === true;
}

/** How many scopes (own + nested) bind `name` — >1 means a nested shadow. */
function bindingCount(fnPath: any, name: string): number {
  let n = fnPath.scope.bindings[name] ? 1 : 0;
  fnPath.traverse({
    Scopable(p: any) {
      if (p.scope !== fnPath.scope && p.scope.bindings[name]) n++;
    },
  });
  return n;
}

/**
 * The identifier of an existing ROOT translator hook declared at the top level
 * of this component (`const t = useTranslations()`, `const t = await
 * getTranslations()`, `const { t } = useTranslation()`), or null. A namespaced
 * hook (`useTranslations("nav")`) is NOT reusable: Transia's keys are flat root
 * keys, so `tNav("key")` would look up `nav.key`. Detected from the AST — a
 * mention in a comment or a nested function doesn't count (audit BA-2).
 */
function existingRootHook(
  fn: any,
  format: HookFormat,
  hookLocals: Map<string, string>,
): { name: string; end: number } | null {
  for (const stmt of fn.body?.body ?? []) {
    if (stmt.type !== "VariableDeclaration") continue;
    for (const d of stmt.declarations) {
      let init = d.init;
      const awaited = init?.type === "AwaitExpression";
      if (awaited) init = init.argument;
      if (init?.type !== "CallExpression" || init.callee.type !== "Identifier") continue;
      // Resolve the callee through the file's real next-intl / react-i18next
      // imports (aliases included) — a same-named wrapper from "@/i18n" is not ours.
      const imported = hookLocals.get(init.callee.name);
      if (!imported) continue;
      // getTranslations() returns a Promise: reusing an un-awaited result would
      // call a Promise (R3 re-review). The hooks are never awaited.
      if ((imported === "getTranslations") !== awaited) continue;
      if (!isRootCall(imported, init.arguments)) continue; // namespaced → not reusable
      if (format === "next-intl" && (imported === "useTranslations" || imported === "getTranslations")) {
        if (d.id.type === "Identifier") return { name: d.id.name, end: stmt.end };
      }
      if (format === "i18next" && imported === "useTranslation" && d.id.type === "ObjectPattern") {
        for (const p of d.id.properties) {
          if (p.type === "ObjectProperty" && !p.computed && p.key.type === "Identifier" && p.key.name === "t") {
            if (p.value.type === "Identifier") return { name: p.value.name, end: stmt.end };
          }
        }
      }
    }
  }
  return null;
}

/**
 * A ROOT translator call: no namespace. `getTranslations({ locale })` (an
 * options object without `namespace`) is root too — and must be reused, since a
 * fresh `getTranslations()` would drop the explicit locale (R3 review).
 */
function isRootCall(imported: string, args: any[]): boolean {
  if (args.length === 0) return true;
  if (imported !== "getTranslations" || args.length !== 1) return false;
  const a = args[0];
  return (
    a.type === "ObjectExpression" &&
    !a.properties.some(
      (p: any) =>
        p.type !== "ObjectProperty" || // spread / method → unknown → not root
        p.computed || // { [k]: v } could be the namespace
        ((p.key?.type === "Identifier" || p.key?.type === "StringLiteral") &&
          (p.key.name ?? p.key.value) === "namespace"),
    )
  );
}

const HOOK_MODULES: Record<string, string[]> = {
  "next-intl": ["useTranslations"],
  "next-intl/server": ["getTranslations"],
  "react-i18next": ["useTranslation"],
};

/** local name -> imported hook name, for VALUE imports of the translator hooks. */
function collectHookLocals(ast: any): Map<string, string> {
  const locals = new Map<string, string>();
  for (const node of ast.program.body) {
    if (node.type !== "ImportDeclaration" || node.importKind === "type") continue;
    const names = HOOK_MODULES[node.source.value];
    if (!names) continue;
    for (const spec of node.specifiers) {
      if (spec.type !== "ImportSpecifier" || spec.importKind === "type") continue;
      const imported = spec.imported?.name ?? spec.imported?.value;
      if (names.includes(imported)) locals.set(spec.local.name, imported);
    }
  }
  return locals;
}

function hookText(format: HookFormat, isAsync: boolean, tName: string, callee: string): string {
  if (format === "next-intl") {
    const call = isAsync ? `await ${callee}()` : `${callee}()`;
    return `const ${tName} = ${call};`;
  }
  return tName === "t"
    ? `const { t } = ${callee}();`
    : `const { t: ${tName} } = ${callee}();`;
}

function importSpecFor(format: HookFormat, isAsync: boolean): ImportSpec {
  if (format === "next-intl") {
    return isAsync
      ? { module: "next-intl/server", name: "getTranslations" }
      : { module: "next-intl", name: "useTranslations" };
  }
  return { module: "react-i18next", name: "useTranslation" };
}

/** Indentation of the body's first statement, if it starts its own line. */
function bodyIndent(source: string, body: any): string {
  const first = body.body?.[0] ?? body.directives?.[0];
  if (first) {
    const lineStart = source.lastIndexOf("\n", first.start - 1) + 1;
    const lead = source.slice(lineStart, first.start);
    if (/^[ \t]+$/.test(lead)) return lead;
  }
  return "  ";
}

/**
 * Plan a hook insertion for every component that contains a wrapped site.
 * `componentStarts` are the start offsets of hook-host functions (components /
 * custom hooks — see candidates.ts#enclosingComponentPath). For each: reuse an
 * existing root hook when it is unshadowed; otherwise insert one with a name
 * that is free in the whole function (`t`, else `tTransia`, …), as the first
 * statement of the body (after any directive prologue) — an AST position, so it
 * can never land inside a string or JSX text (audit BA-5).
 */
export function planHooks(
  source: string,
  componentStarts: string[],
  format: HookFormat,
  /** componentPath -> offset of its first wrapped site (TDZ-safe reuse). */
  firstSiteByComponent: Map<string, number> = new Map(),
  /** componentPath -> offsets of ALL its wrapped sites. */
  sitesByComponent: Map<string, number[]> = new Map(),
): HookPlan {
  const ast = parseSource(source);
  const eol = detectEol(source);
  const starts = new Set(componentStarts.map((s) => Number(s)));
  const pathByStart = new Map<number, any>();
  let programScope: any = null;

  traverse(ast, {
    Program(path: any) {
      programScope = path.scope;
    },
    "FunctionDeclaration|FunctionExpression|ArrowFunctionExpression"(path: any) {
      if (starts.has(path.node.start)) pathByStart.set(path.node.start, path);
    },
  });

  const hookLocals = collectHookLocals(ast);
  // The name to CALL for each hook: the file's own value import of it if there
  // is one, else the plain name — or an alias when that name is already bound
  // to something else (e.g. a wrapper imported from "@/i18n") (R3 review).
  const calleeFor = (spec: ImportSpec): ImportSpec => {
    for (const [local, imported] of hookLocals) {
      if (imported === spec.name && HOOK_MODULES[spec.module]?.includes(imported)) return { ...spec, local };
    }
    if (programScope?.hasBinding(spec.name)) {
      const base = `${spec.name}${spec.module === "react-i18next" ? "I18next" : "NextIntl"}`;
      let local = base;
      for (let n = 2; programScope.hasBinding(local); n++) local = `${base}${n}`;
      return { ...spec, local };
    }
    return spec;
  };

  const insertions: HookInsertion[] = [];
  const importSpecs: ImportSpec[] = [];
  const tNameByComponent = new Map<string, string>();
  const skippedComponents = new Map<string, string>();
  const paramSpanByComponent = new Map<string, [number, number]>();
  const seenImport = new Set<string>();

  const addImport = (spec: ImportSpec) => {
    const k = `${spec.module}:${spec.name}:${spec.local ?? ""}`;
    if (!seenImport.has(k)) {
      seenImport.add(k);
      importSpecs.push(spec);
    }
  };

  for (const start of starts) {
    const key = String(start);
    const path = pathByStart.get(start);
    if (!path) {
      skippedComponents.set(key, "component function not found");
      continue;
    }
    const fn = path.node;
    const isAsync = !!fn.async;
    const bodyIsBlock = fn.body?.type === "BlockStatement";
    if (fn.params?.length > 0) {
      paramSpanByComponent.set(key, [fn.params[0].start, fn.params[fn.params.length - 1].end]);
    }

    if (format === "i18next" && isAsync) {
      skippedComponents.set(key, "async component not supported for i18next");
      continue;
    }

    // Reuse an existing, unshadowed root hook (also what makes re-applying an
    // i18next component idempotent instead of redeclaring `{ t }` — BA-4).
    if (bodyIsBlock) {
      const existing = existingRootHook(fn, format, hookLocals);
      const firstSite = firstSiteByComponent.get(key) ?? Infinity;
      // A site in a nested function DECLARATION can run before the hook line —
      // declarations are hoisted (`const h = renderHeader(); const t = …;`) — so
      // its offset proves nothing (audit A3-4). Then insert a fresh hook first.
      const hoisted: Array<[number, number]> = [];
      path.traverse({
        FunctionDeclaration(inner: any) {
          hoisted.push([inner.node.start, inner.node.end]);
        },
      });
      const inHoisted = (sitesByComponent.get(key) ?? []).some((o) => hoisted.some(([a, b]) => o > a && o < b));
      // Reuse only if declared BEFORE every site — else t("…") would run in the
      // binding's temporal dead zone (ReferenceError) (R3 review).
      if (existing && !inHoisted && existing.end <= firstSite && bindingCount(path, existing.name) === 1) {
        tNameByComponent.set(key, existing.name);
        continue;
      }
    }

    const isTaken = namesTakenIn(path);
    let tName = "t";
    for (let n = 1; isTaken(tName); n++) tName = n === 1 ? "tTransia" : `tTransia${n}`;
    tNameByComponent.set(key, tName);
    const spec = calleeFor(importSpecFor(format, isAsync));
    const hook = hookText(format, isAsync, tName, spec.local ?? spec.name);

    if (!bodyIsBlock) {
      if (fn.type !== "ArrowFunctionExpression") {
        skippedComponents.set(key, "component body is an expression, not a block");
        continue;
      }
      // Expression-bodied arrow: wrap into a block. A parenthesized body
      // (`() => (<jsx/>)`) is wrapped OUTSIDE its parens.
      // The arrow's own end is just past its body, including every wrapping
      // paren — no fragile scan for ")" through nested parens or comments.
      const open = fn.body.extra?.parenthesized ? fn.body.extra.parenStart : fn.body.start;
      const close = fn.end;
      insertions.push({ pos: open, text: `{ ${hook} return ` });
      insertions.push({ pos: close, text: `; }` });
      addImport(spec);
      continue;
    }

    const directives = fn.body.directives ?? [];
    const pos = directives.length > 0 ? directives[directives.length - 1].end : fn.body.start + 1;
    insertions.push({ pos, text: `${eol}${bodyIndent(source, fn.body)}${hook}` });
    addImport(spec);
  }

  return { insertions, importSpecs, tNameByComponent, skippedComponents, paramSpanByComponent };
}

/** Leading comments that must stay first in the file (TS/ESLint/Flow/JSX pragmas). */
// `[\s*]*`: a JSDoc-style block (`/** @jsxImportSource … */`) starts with `*` (A3-9).
const PRAGMA_COMMENT = /^[\s*]*(@ts-(no)?check|@flow|@jsx|@jsxImportSource|@jsxRuntime|eslint-disable|eslint)\b/;

/**
 * Lay out import statements for the needed specs, inserted AFTER any directive
 * prologue ("use client"/"use server") and after existing imports — or, in a
 * file with neither, after a shebang and leading pragma comments
 * (`// @ts-nocheck` must stay on line 1; a shebang must stay first). Specs
 * already imported UNDER THE SAME NAME are skipped (an aliased
 * `useTranslations as useT` doesn't bind `useTranslations` — BA-9).
 */
export function planImports(source: string, specs: ImportSpec[]): HookInsertion[] {
  if (specs.length === 0) return [];
  const ast = parseSource(source);
  const eol = detectEol(source);

  let insertAfter = 0;
  const existing = new Set<string>();

  for (const d of (ast.program as any).directives ?? []) {
    insertAfter = Math.max(insertAfter, d.end);
  }
  for (const node of ast.program.body) {
    if (node.type === "ImportDeclaration") {
      insertAfter = Math.max(insertAfter, node.end ?? 0);
      const mod = (node as any).source.value;
      // A type-only import binds no value — it doesn't satisfy a hook call.
      if ((node as any).importKind === "type") continue;
      for (const spec of (node as any).specifiers) {
        if (spec.type === "ImportSpecifier" && spec.imported?.name && spec.importKind !== "type") {
          existing.add(`${mod}:${spec.imported.name}:${spec.local?.name}`);
        }
      }
    }
  }

  if (insertAfter === 0) {
    const interpreter = (ast.program as any).interpreter;
    if (interpreter) insertAfter = interpreter.end;
    const firstStmt = ast.program.body[0]?.start ?? source.length;
    for (const c of (ast as any).comments ?? []) {
      if (c.end <= firstStmt && c.start >= insertAfter - 1 && PRAGMA_COMMENT.test(c.value)) {
        insertAfter = Math.max(insertAfter, c.end);
      }
    }
  }

  const byModule = new Map<string, string[]>();
  for (const s of specs) {
    const local = s.local ?? s.name;
    if (existing.has(`${s.module}:${s.name}:${local}`)) continue;
    const entry = local === s.name ? s.name : `${s.name} as ${local}`;
    const arr = byModule.get(s.module) ?? [];
    if (!arr.includes(entry)) arr.push(entry);
    byModule.set(s.module, arr);
  }
  if (byModule.size === 0) return [];

  const lines: string[] = [];
  for (const [mod, names] of byModule) {
    lines.push(`import { ${names.join(", ")} } from "${mod}";`);
  }

  let pos: number;
  if (insertAfter > 0) {
    const nl = source.indexOf("\n", insertAfter);
    pos = nl !== -1 ? nl + 1 : insertAfter;
  } else {
    pos = source.charCodeAt(0) === 0xfeff ? 1 : 0; // keep a BOM first
  }
  const text = `${lines.join(eol)}${eol}`;
  // At end-of-file without a trailing newline, start the import on its own line.
  return [{ pos, text: pos === source.length && pos > 0 && !source.endsWith("\n") ? eol + text : text }];
}

export interface MetadataSite {
  start: number;
  end: number;
  key: string;
}

export interface MetadataPlan {
  edits: Array<{ start: number; end: number; replacement: string }>;
  insertions: HookInsertion[];
  importSpecs: ImportSpec[];
  /** Why the metadata was left alone (reported to the user), if it was. */
  skipped?: string;
}

/** Does any node under `node` reference an identifier named `name`? */
function mentionsIdentifier(node: any, name: string): boolean {
  if (!node || typeof node !== "object") return false;
  if (Array.isArray(node)) return node.some((n) => mentionsIdentifier(n, name));
  if (node.type === "Identifier" && node.name === name) return true;
  for (const k of Object.keys(node)) {
    if (k === "loc" || k === "start" || k === "end" || k === "leadingComments" || k === "trailingComments") continue;
    const v = node[k];
    if (v && typeof v === "object" && mentionsIdentifier(v, name)) return true;
  }
  return false;
}

/**
 * E2-9: turn `export const metadata[: Metadata] = {…}` into
 *   export async function generateMetadata()[: Promise<Metadata>] {
 *     const t = await getTranslations();
 *     return {… title: t("key") …};
 *   }
 * — Next.js reads either export, and only the function can read the request's
 * locale. Left alone (and reported) in a client component (`metadata` isn't
 * allowed there), when `generateMetadata` already exists (Next forbids both), or
 * when `getTranslations` names something else in the file.
 */
export function planMetadata(
  source: string,
  decl: { declStart: number; declEnd: number; initStart: number; initEnd: number; typeText?: string },
  sites: MetadataSite[],
): MetadataPlan {
  const empty = (skipped: string): MetadataPlan => ({ edits: [], insertions: [], importSpecs: [], skipped });
  const ast = parseSource(source);
  const program: any = ast.program;
  const eol = detectEol(source);

  if ((program.directives ?? []).some((d: any) => d.value?.value === "use client")) {
    return empty("(metadata in a client component)");
  }

  let local: string | undefined;
  for (const stmt of program.body) {
    const declared =
      stmt.type === "ExportNamedDeclaration" ? stmt.declaration : stmt.type === "FunctionDeclaration" || stmt.type === "VariableDeclaration" ? stmt : null;
    const names: string[] = [];
    if (declared?.type === "FunctionDeclaration" && declared.id) names.push(declared.id.name);
    if (declared?.type === "VariableDeclaration") {
      for (const d of declared.declarations) if (d.id?.type === "Identifier") names.push(d.id.name);
    }
    if (stmt.type === "ExportNamedDeclaration") {
      for (const sp of stmt.specifiers ?? []) {
        const exported = sp.exported?.name ?? sp.exported?.value;
        if (exported) names.push(exported);
      }
    }
    if (names.includes("generateMetadata")) return empty("(metadata: generateMetadata already exists)");

    if (stmt.type === "ImportDeclaration" && stmt.source.value === "next-intl/server" && stmt.importKind !== "type") {
      for (const sp of stmt.specifiers) {
        const imported = sp.imported?.name ?? sp.imported?.value;
        if (sp.type === "ImportSpecifier" && sp.importKind !== "type" && imported === "getTranslations") {
          local = sp.local.name;
        }
      }
    }
  }

  const importSpecs: ImportSpec[] = [];
  if (!local) {
    if (mentionsIdentifier(program, "getTranslations")) return empty("(metadata: `getTranslations` is already used for something else)");
    local = "getTranslations";
    importSpecs.push({ module: "next-intl/server", name: "getTranslations" });
  }

  // `t` unless the metadata object itself refers to something called `t`.
  const initNode = program.body.find((s: any) => s.start === decl.declStart);
  // The `metadata` binding disappears: any other reference to it (`{metadata.title}`,
  // `export { metadata as m }`) would break the build.
  if (program.body.some((st: any) => st !== initNode && mentionsIdentifier(st, "metadata"))) {
    return empty("(metadata: referenced elsewhere in the file)");
  }
  const tName = mentionsIdentifier(initNode, "t") ? "tMeta" : "t";
  const returnType = decl.typeText ? `: Promise<${decl.typeText}>` : "";

  // Re-indent the object one level, since it now sits inside a function body.
  // Never inside a string or template (a line continuation / multi-line template
  // would change its text, and a site's span is overwritten).
  const stringSpans: Array<[number, number]> = [];
  const collectStrings = (n: any): void => {
    if (!n || typeof n !== "object") return;
    if (Array.isArray(n)) return n.forEach(collectStrings);
    if (n.type === "StringLiteral" || n.type === "TemplateLiteral") stringSpans.push([n.start, n.end]);
    for (const k of Object.keys(n)) {
      if (k === "loc" || k === "leadingComments" || k === "trailingComments") continue;
      if (n[k] && typeof n[k] === "object") collectStrings(n[k]);
    }
  };
  collectStrings(initNode);
  const insertions: HookInsertion[] = [];
  for (let i = source.indexOf("\n", decl.initStart); i !== -1 && i < decl.initEnd; i = source.indexOf("\n", i + 1)) {
    const pos = i + 1;
    if (stringSpans.some(([a, b]) => pos > a && pos < b)) continue;
    if (source[pos] !== "\n" && source[pos] !== "\r") insertions.push({ pos, text: "  " });
  }
  // No trailing `;` (semi: false): the closing is an insertion, not an overwrite
  // of an empty range (MagicString rejects that).
  const close = `;${eol}}`;
  if (decl.initEnd === decl.declEnd) insertions.push({ pos: decl.initEnd, text: close });

  return {
    edits: [
      {
        start: decl.declStart,
        end: decl.initStart,
        replacement: `export async function generateMetadata()${returnType} {${eol}  const ${tName} = await ${local}();${eol}  return `,
      },
      ...sites.map((s) => ({ start: s.start, end: s.end, replacement: `${tName}("${s.key}")` })),
      ...(decl.initEnd < decl.declEnd ? [{ start: decl.initEnd, end: decl.declEnd, replacement: close }] : []),
    ],
    insertions,
    importSpecs,
  };
}
