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
function existingRootHook(fn: any, format: HookFormat): string | null {
  for (const stmt of fn.body?.body ?? []) {
    if (stmt.type !== "VariableDeclaration") continue;
    for (const d of stmt.declarations) {
      let init = d.init;
      if (init?.type === "AwaitExpression") init = init.argument;
      if (init?.type !== "CallExpression" || init.callee.type !== "Identifier") continue;
      if (init.arguments.length !== 0) continue; // namespaced → not reusable
      const callee = init.callee.name;
      if (format === "next-intl" && (callee === "useTranslations" || callee === "getTranslations")) {
        if (d.id.type === "Identifier") return d.id.name;
      }
      if (format === "i18next" && callee === "useTranslation" && d.id.type === "ObjectPattern") {
        for (const p of d.id.properties) {
          if (p.type === "ObjectProperty" && !p.computed && p.key.type === "Identifier" && p.key.name === "t") {
            if (p.value.type === "Identifier") return p.value.name;
          }
        }
      }
    }
  }
  return null;
}

function hookText(format: HookFormat, isAsync: boolean, tName: string): string {
  if (format === "next-intl") {
    const call = isAsync ? "await getTranslations()" : "useTranslations()";
    return `const ${tName} = ${call};`;
  }
  return tName === "t"
    ? `const { t } = useTranslation();`
    : `const { t: ${tName} } = useTranslation();`;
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
): HookPlan {
  const ast = parseSource(source);
  const eol = detectEol(source);
  const starts = new Set(componentStarts.map((s) => Number(s)));
  const pathByStart = new Map<number, any>();

  traverse(ast, {
    "FunctionDeclaration|FunctionExpression|ArrowFunctionExpression"(path: any) {
      if (starts.has(path.node.start)) pathByStart.set(path.node.start, path);
    },
  });

  const insertions: HookInsertion[] = [];
  const importSpecs: ImportSpec[] = [];
  const tNameByComponent = new Map<string, string>();
  const skippedComponents = new Map<string, string>();
  const seenImport = new Set<string>();

  const addImport = (spec: ImportSpec) => {
    const k = `${spec.module}:${spec.name}`;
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

    if (format === "i18next" && isAsync) {
      skippedComponents.set(key, "async component not supported for i18next");
      continue;
    }

    // Reuse an existing, unshadowed root hook (also what makes re-applying an
    // i18next component idempotent instead of redeclaring `{ t }` — BA-4).
    if (bodyIsBlock) {
      const existing = existingRootHook(fn, format);
      if (existing && bindingCount(path, existing) === 1) {
        tNameByComponent.set(key, existing);
        continue;
      }
    }

    const isTaken = namesTakenIn(path);
    let tName = "t";
    for (let n = 1; isTaken(tName); n++) tName = n === 1 ? "tTransia" : `tTransia${n}`;
    tNameByComponent.set(key, tName);
    const hook = hookText(format, isAsync, tName);

    if (!bodyIsBlock) {
      if (fn.type !== "ArrowFunctionExpression") {
        skippedComponents.set(key, "component body is an expression, not a block");
        continue;
      }
      // Expression-bodied arrow: wrap into a block. A parenthesized body
      // (`() => (<jsx/>)`) is wrapped OUTSIDE its parens.
      let open = fn.body.start;
      let close = fn.body.end;
      if (fn.body.extra?.parenthesized) {
        open = fn.body.extra.parenStart;
        let j = fn.body.end;
        while (j < source.length && source[j] !== ")") j++;
        close = j + 1;
      }
      insertions.push({ pos: open, text: `{ ${hook} return ` });
      insertions.push({ pos: close, text: `; }` });
      addImport(importSpecFor(format, isAsync));
      continue;
    }

    const directives = fn.body.directives ?? [];
    const pos = directives.length > 0 ? directives[directives.length - 1].end : fn.body.start + 1;
    insertions.push({ pos, text: `${eol}${bodyIndent(source, fn.body)}${hook}` });
    addImport(importSpecFor(format, isAsync));
  }

  return { insertions, importSpecs, tNameByComponent, skippedComponents };
}

/** Leading comments that must stay first in the file (TS/ESLint/Flow/JSX pragmas). */
const PRAGMA_COMMENT = /^\s*(@ts-(no)?check|@flow|@jsx|@jsxImportSource|@jsxRuntime|eslint-disable|eslint)\b/;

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
      for (const spec of (node as any).specifiers) {
        if (
          spec.type === "ImportSpecifier" &&
          spec.imported?.name &&
          spec.local?.name === spec.imported.name
        ) {
          existing.add(`${mod}:${spec.imported.name}`);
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
    if (existing.has(`${s.module}:${s.name}`)) continue;
    const arr = byModule.get(s.module) ?? [];
    if (!arr.includes(s.name)) arr.push(s.name);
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
