import { parse } from "@babel/parser";
import type { Comment } from "@babel/types";
import { isTranslatableString } from "./filters.js";
import { exactStorable } from "../output/plural-rules.js";
import { sanitizeForPrompt } from "./sanitizer.js";
import { hashString } from "../utils/crypto.js";
import { logger } from "../utils/logger.js";
import { escapeIcuText, icuArgName } from "./icu.js";

import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
const traverse = require("@babel/traverse").default ?? require("@babel/traverse");

export type CandidateRole =
  | "jsx-text"
  | "jsx-attr"
  | "jsx-expr-string"
  | "conditional"
  | "template"
  // A run of sibling JSX children — text interleaved with simple `{expr}`
  // interpolations — joined into ONE ICU message (e.g. `Welcome back, {userName}!`).
  // Carries `interpolations`; applied as `{t("key", { name: expr })}`. (F5)
  | "jsx-compound"
  // A run of sibling JSX children that MIXES prose with inline markup elements
  // (e.g. `agree to our <a>Terms</a>`), joined into ONE message with ICU tag
  // placeholders `<tag>…</tag>` (and any simple interpolations). Carries
  // `richTags` + `interpolations`; applied via next-intl `t.rich("key", { tag:
  // (chunks) => <el>{chunks}</el>, name: expr })`. (F4)
  | "jsx-rich"
  // A `count === 1 ? singular : plural` ternary joined into ONE ICU plural
  // message `{count, plural, one {…} other {…}}`. Carries the count as its single
  // `interpolations` entry; applied as `t("key", { count: <expr> })` (already
  // inside a `{}` container, like `template`). next-intl only. (F7)
  | "plural"
  // A copy value in a Next.js page/layout `export const metadata = {…}` (page
  // <title>, meta description). Carries `metadata` (the declaration's spans);
  // applied by rewriting the export into `generateMetadata`. next-intl only. (E2-9)
  | "metadata";

/** Byte spans of an `export const metadata = …` declaration (shared by its sites). */
export interface MetadataDecl {
  /** The whole `export const metadata…;` statement. */
  declStart: number;
  declEnd: number;
  /** The initializer expression (object, incl. any `satisfies`/`as` wrapper). */
  initStart: number;
  initEnd: number;
  /** Source text of the declarator's type annotation (`Metadata`), if any. */
  typeText?: string;
}

/**
 * A single translatable site in a source file, identified by its exact byte
 * range — NOT by its text. Both extraction and application consume the same
 * records, so they can never disagree about what to touch. Classification
 * (is this user-facing copy?) is a separate concern (see classify.ts); this
 * recorder only records sites and the context a classifier needs.
 */
export interface Candidate {
  /** Byte offset of the span to replace (== source.slice(start,end)). */
  start: number;
  end: number;
  role: CandidateRole;
  /** For jsx-attr: the attribute name (e.g. "alt", "className"). */
  attribute?: string;
  /** For jsx-attr: true when the value was ALREADY in `{...}` (e.g. title={"x"}). */
  attrExpressionContainer?: boolean;
  /** Nearest enclosing JSX element's tag name (undefined for fragments/member/namespaced). */
  elementName?: string;
  /** Auto-derived role hint for the prompt (e.g. "button label", "image alt text"), or undefined. */
  autoContext?: string;
  /** True if the string is an operand of a comparison (===, !==, <, > ...). */
  insideComparison: boolean;
  /** Nearest enclosing call callee name (e.g. "cn", "clsx", "t"). */
  insideCall?: string;
  /** sanitizeForPrompt output — what gets hashed and translated. */
  sanitized: string;
  /** Content hash of `sanitized` (stable key input). */
  hash: string;
  /** Stable id of the enclosing component function (start offset as string). */
  componentPath: string;
  /** Nearest-preceding `transia-context` comment (in source order), if any. */
  context: string | null;
  /** 1-based source line. */
  line: number;
  /** Template interpolation expressions, in order. */
  interpolations?: { name: string; exprStart: number; exprEnd: number }[];
  /**
   * For jsx-rich: the inline markup elements in the message, in document order
   * (one entry per element). `name` is the (disambiguated) ICU tag placeholder;
   * `openStart`/`openEnd` slice to the element's opening tag (`<a href="/x">`);
   * `elementName` is the real tag for the closing tag of the render function.
   */
  richTags?: { name: string; openStart: number; openEnd: number; elementName: string; voidTag?: boolean }[];
  /** For metadata: the declaration it belongs to. */
  metadata?: MetadataDecl;
  /**
   * Whitespace at the edges of a literal/template value, trimmed from the
   * message: apply keeps it OUTSIDE the t() call (`\`${t("k")} \``) so the
   * English render is unchanged (audit A3-1).
   */
  edgeLead?: string;
  edgeTrail?: string;
}

const COMPARISON_OPERATORS = new Set(["==", "===", "!=", "!==", "<", ">", "<=", ">="]);

/**
 * Role hints derived from a string's syntactic position, passed to the LLM as
 * per-string context. We emit a hint only for high-signal positions — a button
 * label, a heading, an alt text translate differently from prose — and stay
 * silent for generic containers (p/span/div) and custom components, so we never
 * pay prompt tokens for noise. These hints only reach the prompt (and state
 * metadata); they never influence the apply edit or the content hash.
 */
const ELEMENT_CONTEXT: Record<string, string> = {
  button: "button label",
  a: "link text",
  h1: "heading",
  h2: "heading",
  h3: "heading",
  h4: "heading",
  h5: "heading",
  h6: "heading",
  label: "form field label",
  option: "dropdown option",
  th: "table column header",
  summary: "expandable section summary",
  figcaption: "image caption",
  legend: "fieldset legend",
};

const ATTR_CONTEXT: Record<string, string> = {
  alt: "image alt text",
  placeholder: "input placeholder text",
  title: "tooltip / title text",
  label: "label",
  "aria-label": "accessibility label (screen reader)",
  "aria-description": "accessibility description (screen reader)",
  "aria-roledescription": "accessibility role description (screen reader)",
  "aria-placeholder": "accessibility placeholder (screen reader)",
};

/** The nearest enclosing JSX element's tag name, or undefined. */
function enclosingElementName(path: any): string | undefined {
  let current = path;
  while (current) {
    if (current.node?.type === "JSXElement") {
      const nameNode = current.node.openingElement?.name;
      if (nameNode?.type === "JSXIdentifier" && typeof nameNode.name === "string") {
        return nameNode.name;
      }
      return undefined; // member-expression / namespaced names carry no HTML role
    }
    current = current.parentPath;
  }
  return undefined;
}

/** Map (role, attribute, elementName) to a short role hint, or undefined when none fits. */
function deriveAutoContext(
  role: CandidateRole,
  attribute: string | undefined,
  elementName: string | undefined,
): string | undefined {
  // Any role that feeds an attribute (bare, ternary, template) gets the
  // attribute's hint — `title={c ? "Open" : "Close"}` is tooltip text, not a label.
  if (attribute) {
    return ATTR_CONTEXT[attribute.toLowerCase()];
  }
  if (elementName) return ELEMENT_CONTEXT[elementName];
  return undefined;
}

interface ContextComment {
  line: number;
  column: number;
  text: string;
}

/**
 * Collect EVERY `transia-context:` comment in the file with its source
 * position, sorted in source order (line, then column). A string then takes the
 * nearest comment that precedes it in source order (see resolveExplicitContext),
 * so an author can scope context per section instead of one directive for the
 * whole file.
 */
function collectContextComments(comments?: Comment[] | null): ContextComment[] {
  const out: ContextComment[] = [];
  if (!comments) return out;
  for (const comment of comments) {
    const match = comment.value.match(/transia-context:\s*(.+)/);
    if (match) {
      out.push({
        line: comment.loc?.start.line ?? 0,
        column: comment.loc?.start.column ?? 0,
        text: match[1].trim(),
      });
    }
  }
  out.sort((a, b) => a.line - b.line || a.column - b.column);
  return out;
}

/**
 * The explicit context for a string at (`line`, `column`): the text of the last
 * `transia-context` comment that precedes the string in source order (an earlier
 * line, or the same line at an earlier-or-equal column), or null if none
 * precedes it. A directive therefore applies to what comes AFTER it — a comment
 * sitting to the right of a string on the same line does not back-fill that
 * string. A top-of-file comment still applies to everything after it.
 */
function resolveExplicitContext(
  line: number,
  column: number,
  comments: ContextComment[],
): string | null {
  let found: string | null = null;
  for (const c of comments) {
    const precedes = c.line < line || (c.line === line && c.column <= column);
    if (precedes) found = c.text;
    else break;
  }
  return found;
}

const JSX_ENTITY = /^&(#\d+|#[xX][0-9a-fA-F]+|[a-zA-Z][a-zA-Z0-9]*);/;
/** Named entities that decode to whitespace (JS `\s`), so `.trim()` removes them. */
const WHITESPACE_ENTITIES: Record<string, string> = {
  nbsp: " ",
  ensp: " ",
  emsp: " ",
  thinsp: " ",
};

/**
 * Audit BP-2: Babel's JSXText `value` is entity-DECODED, but spans are RAW
 * source offsets — `&nbsp;` is 6 bytes in source and 1 char decoded. Measure the
 * edge whitespace that `.trim()` removes from the decoded text IN RAW BYTES,
 * treating each entity as one token, so the span never splits an entity (which
 * left a stray `;` / `&` rendered in every locale). The trimmed edges stay in the
 * source, outside the call, so React still renders them.
 */
function rawEdgeTrim(raw: string): { leading: number; trailing: number } {
  const tokens: Array<{ len: number; ws: boolean }> = [];
  for (let i = 0; i < raw.length; ) {
    const m = raw[i] === "&" ? JSX_ENTITY.exec(raw.slice(i)) : null;
    if (m) {
      const body = m[1];
      let decoded: string | undefined;
      if (body[0] === "#") {
        const code = body[1] === "x" || body[1] === "X" ? parseInt(body.slice(2), 16) : parseInt(body.slice(1), 10);
        decoded = Number.isFinite(code) && code <= 0x10ffff ? String.fromCodePoint(code) : undefined;
      } else {
        decoded = WHITESPACE_ENTITIES[body];
      }
      tokens.push({ len: m[0].length, ws: decoded !== undefined && /^\s+$/.test(decoded) });
      i += m[0].length;
    } else {
      tokens.push({ len: 1, ws: /\s/.test(raw[i]) });
      i += 1;
    }
  }
  let leading = 0;
  let a = 0;
  while (a < tokens.length && tokens[a].ws) leading += tokens[a++].len;
  let trailing = 0;
  let b = tokens.length - 1;
  while (b >= a && tokens[b].ws) trailing += tokens[b--].len;
  return { leading, trailing };
}

/** Raw-byte edge trims of a JSXText node (see {@link rawEdgeTrim}). */
function jsxTextEdges(node: any, source: string): { leading: number; trailing: number } {
  return rawEdgeTrim(source.slice(node.start, node.end));
}

/** Where a literal's VALUE ends up: rendered as a JSX child, or fed to an attribute. */
type LiteralSink = { kind: "child" } | { kind: "attr"; name: string | undefined };

/** Transparent wrappers that pass their operand's value through unchanged. */
const TRANSPARENT_WRAPPERS = new Set([
  "ParenthesizedExpression",
  "TSAsExpression",
  "TSSatisfiesExpression",
  "TSNonNullExpression",
  "TSTypeAssertion",
]);

/**
 * E2-4: follow a string/template literal UP through value-propagating edges only,
 * and report where its value is consumed. Propagating edges:
 *   - `?:` as consequent/alternate (never the test);
 *   - `&&` right operand; `||` / `??` either operand;
 *   - a template literal's interpolated expression (part of the template's value);
 *   - the last expression of a sequence; TS/paren wrappers.
 * The FIRST non-propagating ancestor decides: a JSX expression container (child or
 * attribute) or a JSXAttribute → a sink; anything else — a call/`new` argument, an
 * object property, an array element, a TS type, a comparison, an assignment —
 * means the value is data/config, not rendered copy → null. Stopping at the
 * nearest container keeps JSX nested inside callbacks working
 * (`{items.map(i => <li title="Hi"/>)}` → "Hi" sinks into `title`).
 */
function literalSink(path: any): LiteralSink | null {
  let child = path;
  let parent = path.parentPath;
  while (parent) {
    const node = parent.node;
    const type = node?.type;
    if (type === "ConditionalExpression") {
      if (child.node === node.test) return null;
    } else if (type === "LogicalExpression") {
      if (node.operator === "&&" && child.node === node.left) return null;
    } else if (type === "TemplateLiteral") {
      // interpolated into the template's value — keep walking
    } else if (type === "SequenceExpression") {
      if (child.node !== node.expressions[node.expressions.length - 1]) return null;
    } else if (type === "BinaryExpression") {
      // String concatenation renders both operands ("Page " + n + " of " + total);
      // any other operator (comparison, arithmetic) consumes the value.
      if (node.operator !== "+") return null;
    } else if (type === "TSAsExpression" && isConstAssertion(node)) {
      // `"x" as const` — rewriting to `t(…) as const` is a TS error (TS1355).
      return null;
    } else if (TRANSPARENT_WRAPPERS.has(type)) {
      // pass-through
    } else if (type === "JSXExpressionContainer") {
      const owner = parent.parentPath?.node;
      if (owner?.type === "JSXAttribute") return { kind: "attr", name: jsxAttrName(owner) };
      if (owner?.type === "JSXElement" || owner?.type === "JSXFragment") return { kind: "child" };
      return null;
    } else if (type === "JSXAttribute") {
      return { kind: "attr", name: jsxAttrName(node) };
    } else {
      return null;
    }
    child = parent;
    parent = parent.parentPath;
  }
  return null;
}

function isConstAssertion(node: any): boolean {
  const ann = node.typeAnnotation;
  return ann?.type === "TSTypeReference" && ann.typeName?.type === "Identifier" && ann.typeName.name === "const";
}

function jsxAttrName(attr: any): string | undefined {
  const n = attr?.name;
  if (n?.type === "JSXIdentifier") return n.name;
  if (n?.type === "JSXNamespacedName") return `${n.namespace.name}:${n.name.name}`;
  return undefined;
}

function isInsideImport(path: any): boolean {
  let current = path;
  while (current) {
    if (current.node?.type === "ImportDeclaration") return true;
    current = current.parentPath;
  }
  return false;
}

/** console.*, require(), import(), and test-framework calls are never candidates. */
function isInsideSkippableCall(path: any): boolean {
  let current = path.parentPath;
  while (current) {
    if (current.node?.type === "CallExpression") {
      const callee = current.node.callee;
      if (
        callee.type === "MemberExpression" &&
        callee.object?.type === "Identifier" &&
        callee.object.name === "console"
      ) {
        return true;
      }
      if (callee.type === "Identifier" && callee.name === "require") return true;
      if (callee.type === "Import") return true;
      if (
        callee.type === "Identifier" &&
        ["test", "describe", "it", "expect", "beforeEach", "afterEach", "beforeAll", "afterAll"].includes(
          callee.name,
        )
      ) {
        return true;
      }
    }
    if (current.node?.type === "TaggedTemplateExpression") {
      const tag = current.node.tag;
      if (
        tag.type === "MemberExpression" &&
        tag.object?.type === "Identifier" &&
        tag.object.name === "styled"
      ) {
        return true;
      }
      if (
        tag.type === "Identifier" &&
        ["css", "keyframes", "createGlobalStyle", "injectGlobal"].includes(tag.name)
      ) {
        return true;
      }
    }
    current = current.parentPath;
  }
  return false;
}

function detectInsideComparison(path: any): boolean {
  let child = path;
  let current = path.parentPath;
  while (current) {
    const node = current.node;
    if (node?.type === "BinaryExpression" && COMPARISON_OPERATORS.has(node.operator)) {
      return true;
    }
    // Only the `case "x":` TEST is a comparison operand — JSX rendered in the
    // case's body (`case "loading": return <p>Loading…</p>`) is copy (audit BP-1).
    if (node?.type === "SwitchCase" && node.test && child.node === node.test) {
      return true;
    }
    child = current;
    current = current.parentPath;
  }
  return false;
}

function calleeName(callee: any): string | undefined {
  if (!callee) return undefined;
  if (callee.type === "Identifier") return callee.name;
  if (callee.type === "MemberExpression" && callee.property?.type === "Identifier") {
    return callee.property.name;
  }
  return undefined;
}

function enclosingCallName(path: any): string | undefined {
  let current = path.parentPath;
  while (current) {
    if (current.node?.type === "CallExpression") {
      return calleeName(current.node.callee);
    }
    current = current.parentPath;
  }
  return undefined;
}

/**
 * The component function a site belongs to, for hook insertion. Inline
 * callbacks (map/forEach args) are skipped so the hook lands in the component,
 * not the callback.
 */
function enclosingComponentPath(path: any): string {
  // Audit BA-3: a hook may only live at the top level of a component or custom
  // hook (Rules of Hooks). Callbacks, event handlers and lowercase helpers
  // INSIDE a component are skipped — they close over the component's `t`. A
  // site with no such host (module-level helper / JSX, class component) gets ""
  // and is skipped + reported by apply, never wired into the wrong function.
  let current = path.parentPath;
  while (current) {
    const type = current.node?.type;
    if (
      (type === "FunctionDeclaration" ||
        type === "FunctionExpression" ||
        type === "ArrowFunctionExpression") &&
      isHookHost(current)
    ) {
      return String(current.node.start);
    }
    current = current.parentPath;
  }
  return "";
}

const COMPONENT_WRAPPERS = new Set(["forwardRef", "memo"]);

/** `forwardRef` / `memo` / `React.forwardRef` / `React.memo`. */
function isComponentWrapper(callee: any): boolean {
  if (callee?.type === "Identifier") return COMPONENT_WRAPPERS.has(callee.name);
  return (
    callee?.type === "MemberExpression" &&
    !callee.computed &&
    callee.property?.type === "Identifier" &&
    COMPONENT_WRAPPERS.has(callee.property.name)
  );
}

const isHostName = (name: string | undefined): boolean =>
  !!name && (/^[A-Z]/.test(name) || /^use[A-Z0-9]/.test(name));

const CAST_WRAPPERS = new Set([
  "TSAsExpression",
  "TSSatisfiesExpression",
  "TSNonNullExpression",
  "TSTypeAssertion",
  "ParenthesizedExpression",
]);

/** `const page: React.FC = …` / `FC<P>` / `FunctionComponent` — typed as a component. */
function hasComponentType(id: any): boolean {
  const t = id?.typeAnnotation?.typeAnnotation;
  if (t?.type !== "TSTypeReference") return false;
  const n = t.typeName;
  const name = n?.type === "Identifier" ? n.name : n?.type === "TSQualifiedName" ? n.right?.name : undefined;
  return name === "FC" || name === "FunctionComponent" || name === "VFC";
}

/** True if `name` is the module's default export (`export default page` / `export { page as default }`). */
function isDefaultExportedName(fnPath: any, name: string): boolean {
  const program = fnPath.findParent((p: any) => p.isProgram());
  for (const stmt of program?.node.body ?? []) {
    if (stmt.type === "ExportDefaultDeclaration" && stmt.declaration?.type === "Identifier" && stmt.declaration.name === name) {
      return true;
    }
    if (stmt.type === "ExportNamedDeclaration" && !stmt.source) {
      for (const sp of stmt.specifiers ?? []) {
        const exported = sp.exported?.name ?? sp.exported?.value;
        if (sp.local?.name === name && exported === "default") return true;
      }
    }
  }
  return false;
}

/** `module.exports = …` / `exports.default = …` — a CommonJS default export. */
function isCommonJsDefault(left: any): boolean {
  if (left?.type !== "MemberExpression" || left.computed) return false;
  const obj = left.object;
  const prop = left.property?.name;
  return (
    (obj?.type === "Identifier" && obj.name === "module" && prop === "exports") ||
    (obj?.type === "Identifier" && obj.name === "exports" && prop === "default")
  );
}

/**
 * Does this binding position name a component? `viaChain` = the function reached
 * it through a HOC call chain (`observer(fn)`): then only a PascalCase / FC-typed
 * owner or a NON-async default export qualifies — a `use*` name bound to a
 * factory call (`const useModal = create(fn)`) is a store, not a hook host.
 */
function ownerIsHost(fnPath: any, owner: any, valueNode: any, viaChain: boolean, isAsync: boolean): boolean {
  if (!owner) return false;
  if (owner.type === "ExportDefaultDeclaration") return !(viaChain && isAsync);
  if (owner.type === "VariableDeclarator" && owner.init === valueNode && owner.id?.type === "Identifier") {
    const name = owner.id.name;
    if (/^[A-Z]/.test(name) || hasComponentType(owner.id)) return true;
    if (!viaChain && /^use[A-Z0-9]/.test(name)) return true;
    return !viaChain && isDefaultExportedName(fnPath, name);
  }
  if (owner.type === "AssignmentExpression" && owner.right === valueNode) {
    const left = owner.left;
    if (isCommonJsDefault(left)) return true;
    if (left.type === "Identifier") return /^[A-Z]/.test(left.name) || (!viaChain && /^use[A-Z0-9]/.test(left.name));
    // Compound component: `Card.Header = () => …`
    return left.type === "MemberExpression" && !left.computed && left.property?.type === "Identifier" && /^[A-Z]/.test(left.property.name);
  }
  // Router/config props that ARE rendered as components:
  // `{ component: () => … }`, `{ notFoundComponent: … }`, `{ Header: () => … }`.
  if (owner.type === "ObjectProperty" && owner.value === valueNode && !owner.computed) {
    const key = owner.key?.name ?? owner.key?.value;
    return typeof key === "string" && (/^[A-Z]/.test(key) || /component$/i.test(key));
  }
  return false;
}

/** Factories whose callback runs OUTSIDE render (stores, atoms, contexts, slices). */
const FACTORY_CALLEES = new Set([
  "create", "createStore", "createWithEqualityFn", "atom", "atomFamily", "createContext",
  "createSlice", "createSelector", "createAsyncThunk", "defineStore", "defineConfig",
]);

/** Array / promise methods whose callbacks are loops or async continuations. */
const CALLBACK_METHODS = new Set([
  "map", "forEach", "filter", "reduce", "reduceRight", "flatMap", "some", "every",
  "find", "findIndex", "findLast", "sort", "then", "catch", "finally",
]);

/**
 * Can this function host a hook (Rules of Hooks)? Only in a DECLARATION-LIKE
 * position: a declared component / custom hook (`function Card`, `function
 * useX`, or a lowercase function that is the default export), a function bound
 * to a PascalCase name / `: React.FC` / `use*` name, a default export (ESM or
 * CommonJS), a compound member (`Card.Header = …`), a component-valued object
 * property (`{ component: () => … }`), or the first argument of a HOC call chain
 * ending in a PascalCase owner or a non-async default export (`observer(…)`,
 * `connect(m)(…)`, `mobx.observer(…)`, `memo(forwardRef(…))`). NOT a host: a
 * callback to an array/promise method or to a hook (`items.map(function
 * Item(){})`, `useCallback(…)`), a store/context/atom factory callback
 * (`create(fn)` runs at module load), or a config argument whose call is itself
 * called (`connect(mapState)(Comp)`).
 */
function isHookHost(fnPath: any): boolean {
  const node = fnPath.node;
  const isAsync = !!node.async;
  if (node.type === "FunctionDeclaration") {
    const name = node.id?.name;
    // A function nested in another one is a component only if it is used ONLY
    // as a JSX element (`<Row />`). Called directly (`return Empty()`) or passed
    // as a callback (`items.map(Row)`, `renderItem={Row}`), a hook in it would
    // run conditionally / once per item (audit A3-8, R10 review). Its sites then
    // use the parent's hook through the closure.
    if (name && fnPath.getFunctionParent?.()) {
      const binding = fnPath.parentPath?.scope?.getBinding(name);
      const jsxName = (r: any) => r.parent?.type === "JSXOpeningElement" || r.parent?.type === "JSXClosingElement";
      if (binding?.referencePaths?.some((r: any) => !jsxName(r))) return false;
    }
    return (
      isHostName(name) ||
      fnPath.parentPath?.node?.type === "ExportDefaultDeclaration" ||
      (!!name && isDefaultExportedName(fnPath, name))
    );
  }
  // Climb through casts / parens to the value's real position.
  let valuePath = fnPath;
  let parent = fnPath.parentPath;
  while (parent && CAST_WRAPPERS.has(parent.node.type)) {
    valuePath = parent;
    parent = parent.parentPath;
  }
  if (!parent) return false;
  if (ownerIsHost(fnPath, parent.node, valuePath.node, false, isAsync)) return true;

  if (parent.node.type === "CallExpression" && parent.node.arguments[0] === valuePath.node) {
    const callee = parent.node.callee;
    if (isComponentWrapper(callee)) return true;
    if (callee?.type === "Identifier" && (/^use[A-Z0-9]/.test(callee.name) || FACTORY_CALLEES.has(callee.name))) {
      return false;
    }
    if (
      callee?.type === "MemberExpression" &&
      !callee.computed &&
      callee.property?.type === "Identifier" &&
      CALLBACK_METHODS.has(callee.property.name)
    ) {
      return false;
    }
    // `connect(mapState)(Comp)`: the function's call is itself CALLED — it is a
    // config argument, not the wrapped component.
    const grand = parent.parentPath?.node;
    if (grand?.type === "CallExpression" && grand.callee === parent.node) return false;
    // Walk the HOC chain `hoc(a)(fn)` / `hoc(fn)` / `memo(hoc(fn))` to its owner.
    let chain = parent;
    while (
      chain.parentPath &&
      ((chain.parentPath.node.type === "CallExpression" &&
        (chain.parentPath.node.callee === chain.node || chain.parentPath.node.arguments[0] === chain.node)) ||
        CAST_WRAPPERS.has(chain.parentPath.node.type))
    ) {
      chain = chain.parentPath;
    }
    return ownerIsHost(fnPath, chain.parentPath?.node, chain.node, true, isAsync);
  }
  return false;
}

/**
 * Render a single JSXText node to the string React actually displays — a port of
 * Babel's `cleanJSXElementLiteralChild`: split on newlines, drop whitespace-only
 * lines, trim whitespace adjacent to a newline, and join the surviving lines with
 * a single space. Same-line leading/trailing spaces are preserved (significant
 * between words); newline-only whitespace at a boundary collapses to NOTHING, not
 * a space — so a message assembled from these matches the rendered output.
 */
function cleanJsxText(value: string): string {
  const lines = value.split(/\r\n|\n|\r/);
  // Babel initialises this to 0 (NOT -1): for an all-whitespace value (e.g. a
  // single-space separator " " between two `{expr}` or elements) this keeps the
  // sole line as the "last non-empty" one, so no trailing space is appended — it
  // stays one space, the way React renders it. With -1, every surviving line gets
  // a trailing space, silently doubling a single-space separator.
  let lastNonEmpty = 0;
  for (let i = 0; i < lines.length; i++) {
    if (/[^ \t]/.test(lines[i])) lastNonEmpty = i;
  }
  let out = "";
  for (let i = 0; i < lines.length; i++) {
    let line = lines[i].replace(/\t/g, " ");
    if (i !== 0) line = line.replace(/^ +/, "");
    if (i !== lines.length - 1) line = line.replace(/ +$/, "");
    if (!line) continue;
    if (i !== lastNonEmpty) line += " ";
    out += line;
  }
  return out;
}

/**
 * The placeholder name for a "simple" interpolation expression, or null when the
 * expression is anything we won't turn into an ICU `{name}` value (a call, a
 * ternary, a string literal, a computed member, etc.). Simple == a bare
 * identifier (`userName`) or a dotted member (`user.firstName` → `firstName`).
 */
function simpleInterpName(expr: any): string | null {
  if (!expr) return null;
  if (expr.type === "Identifier") return expr.name;
  if (
    expr.type === "MemberExpression" &&
    !expr.computed &&
    expr.property?.type === "Identifier"
  ) {
    return expr.property.name;
  }
  return null;
}

interface RawInterp {
  baseName: string;
  exprStart: number;
  exprEnd: number;
}

/**
 * Assign each interpolation a placeholder name UNIQUE per distinct expression
 * text. Interpolations with identical source text share one name (and one values
 * entry — `{name} … {name}` → one `name:`). Distinct expressions that would
 * collide on a base name (e.g. `sender.name` and `receiver.name` → both "name")
 * are numbered (`name`, `name2`, …) so neither value is silently dropped at apply
 * time. Returns per-occurrence `names` (to build the message) and the
 * de-duplicated `interpolations` (one per unique name, first-occurrence order).
 */
/**
 * i18next reads these keys of t()'s options object as OPTIONS, not values:
 * `t(k, { ns })` would look the text up in another namespace, `{ lng }` in
 * another language, `{ context }` under a suffixed key (R12 review). A value
 * with such a name gets a "Value" suffix in i18next messages.
 */
export const I18NEXT_OPTION_NAMES = new Set([
  "lng",
  "lngs",
  "ns",
  "context",
  "defaultValue",
  "returnObjects",
  "returnDetails",
  "joinArrays",
  "postProcess",
  "interpolation",
  "keySeparator",
  "nsSeparator",
  "ordinal",
  "replace",
  "fallbackLng",
  "skipInterpolation",
]);

function assignInterpNames(
  raws: RawInterp[],
  source: string,
  /** Names to avoid (i18next option keys) — next-intl passes none, so its keys never change. */
  reserved?: Set<string>,
): { names: string[]; interpolations: NonNullable<Candidate["interpolations"]> } {
  const nameByExpr = new Map<string, string>();
  const used = new Set<string>();
  const names: string[] = [];
  const interpolations: NonNullable<Candidate["interpolations"]> = [];
  for (const r of raws) {
    const exprText = source.slice(r.exprStart, r.exprEnd);
    let name = nameByExpr.get(exprText);
    if (name === undefined) {
      const raw = icuArgName(r.baseName); // `{$total}` is invalid ICU (BP-6)
      const base = reserved?.has(raw) ? `${raw}Value` : raw;
      name = base;
      for (let n = 2; used.has(name); n++) name = `${base}${n}`;
      used.add(name);
      nameByExpr.set(exprText, name);
      interpolations.push({ name, exprStart: r.exprStart, exprEnd: r.exprEnd });
    }
    names.push(name);
  }
  return { names, interpolations };
}

/**
 * The value a `{…}` child renders VERBATIM when it is a static string —
 * `{" "}` (Prettier inserts one on every wrapped line), `{"text"}`, or a
 * template with no `${}` — or null. React renders it exactly, so it joins the
 * surrounding text instead of breaking the sentence apart (audit E2-2).
 */
function staticStringValue(expr: any): string | null {
  if (expr?.type === "StringLiteral") return expr.value;
  if (expr?.type === "TemplateLiteral" && expr.expressions.length === 0) {
    return expr.quasis.map((q: any) => q.value.cooked ?? q.value.raw).join("");
  }
  return null;
}

/** Methods that turn a value into display text (a primitive) — safe as an ICU value. */
const FORMAT_METHODS = new Set([
  "toLocaleDateString",
  "toLocaleTimeString",
  "toLocaleString",
  "toFixed",
  "toPrecision",
  "toString",
  "toUpperCase",
  "toLowerCase",
  "trim",
  "join",
  "format",
]);

/**
 * Names that conventionally hold React NODES (`children`, `icon`, `startIcon`,
 * `avatar`, `actions`…). next-intl values must be primitives: lifting one into
 * `t(…, { children })` breaks the type check (and the whole apply) or renders
 * the key (audit A3-2). Such a sentence falls back to per-node extraction.
 */
const REACT_NODE_NAME =
  /^(?:children|icon|element|node|component|slot|avatar|badge|logo|image|img|content|actions?|extra|prefix|suffix|addon|adornment|leading|trailing|render\w*|trigger)$|(?:Icon|Element|Node|Component|Slot|Avatar|Badge|Logo|Image|Img|Adornment|Content|Trigger)$/;

/** A plain name for a value expression's placeholder (`user.name` → name), or null. */
function valueNameOf(node: any): string | null {
  if (!node) return null;
  if (node.type === "Identifier") return node.name;
  if (
    (node.type === "MemberExpression" || node.type === "OptionalMemberExpression") &&
    !node.computed &&
    node.property?.type === "Identifier"
  ) {
    return node.property.name;
  }
  return null;
}

/**
 * The placeholder base name for an interpolation that is safe to move into the
 * `t()` values object, or null to fall back. next-intl values must be PRIMITIVES,
 * so besides plain identifiers / members, only calls that clearly produce display
 * text qualify: `formatDate(renewal)` / `formatPrice(x)` / `String(n)` and
 * `renewal.toLocaleDateString(…)` / `price.toFixed(2)` / `fmt.format(n)` (audit
 * E2-2). Anything that might render markup (`renderLink()`, `.map(…)`, a
 * ternary, JSX) is NOT lifted.
 */
function valueInterpName(expr: any): string | null {
  const plain = valueNameOf(expr);
  if (plain) return REACT_NODE_NAME.test(plain) ? null : plain;
  if (expr?.type !== "CallExpression" && expr?.type !== "OptionalCallExpression") return null;
  const callee = expr.callee;
  const arg0 = expr.arguments?.[0];
  if (
    (callee?.type === "MemberExpression" || callee?.type === "OptionalMemberExpression") &&
    !callee.computed &&
    callee.property?.type === "Identifier" &&
    FORMAT_METHODS.has(callee.property.name)
  ) {
    // `fmt.format(n)` names the formatted argument; `x.toFixed(2)` names `x`.
    if (callee.property.name === "format") return valueNameOf(arg0) ?? "value";
    return valueNameOf(callee.object) ?? "value";
  }
  if (callee?.type === "Identifier" && /^(?:format[A-Z0-9_]\w*|format|fmt[A-Z0-9_]\w*|String|Number)$/.test(callee.name)) {
    return valueNameOf(arg0) ?? "value";
  }
  return null;
}

/**
 * A choice between messages, written as a ternary chain on ONE selector:
 *   plural — `n === 0 ? … : n === 1 ? … : …` (integer literals; `!== 1` flips a
 *            single test) → `{n, plural, =0 {…} =1 {…} other {…}}`
 *   select — `g === "female" ? … : g === "male" ? … : …` (plain-word string
 *            literals: letters, digits, `_` — `-` is ICU syntax) → `{g, select, female {…} male {…} other {…}}`
 * The final else is `other`. Returns null for anything else (mixed selectors or
 * kinds, duplicate keys, a key ICU can't express, `other` as a literal key).
 */
interface Choice {
  kind: "plural" | "select";
  selector: any;
  selectorText: string;
  cases: Array<{ key: string; branch: any }>;
}

/**
 * Per-file: is the output ICU (next-intl) or i18next? Set by recordCandidates
 * (synchronous, like activeTrans). i18next stores a plural as key_zero /
 * key_one / key_other … resolved by Intl.PluralRules, so its choices are
 * narrower (see finishChoice).
 */
let activeIcu = true;
/** Per-file: the project's source locale (see RecordOptions.sourceLocale). */
let activeSourceLocale = "en";

/**
 * i18next can express a plural keyed `=0` (its `_zero`, any language), `=1`
 * (`_one` where one means exactly 1) and `other` — no select, no `=2`. Arms are
 * put in canonical order so the catalog, read back, folds to the SAME message
 * (the key embeds its hash). ICU output passes through unchanged.
 */
function finishChoice(choice: Choice | null, source: string): Choice | null {
  if (!choice || activeIcu) return choice;
  const order: Record<string, number> = { "=0": 0, "=1": 1, other: 2 };
  if (choice.kind !== "plural" || choice.cases.some((c) => !(c.key in order))) return null;
  // The source catalog must hold each exact text losslessly, or it can't be
  // read back as the same message (R14 review): lv's zero also covers 10–20;
  // ru's one also 21, 31 … (only a text showing the count fits); ja has no one.
  for (const c of choice.cases) {
    if (c.key === "other") continue;
    const can = exactStorable(activeSourceLocale, c.key as "=0" | "=1");
    if (can === "no") return null;
    if (can === "with-count") {
      const b = c.branch;
      const shows =
        b?.type === "TemplateLiteral" &&
        b.expressions.some((e: any) => source.slice(e.start, e.end) === choice.selectorText);
      if (!shows) return null;
    }
  }
  return { ...choice, cases: [...choice.cases].sort((a, b) => order[a.key] - order[b.key]) };
}

function parseChoice(node: any, source: string): Choice | null {
  return finishChoice(parseChoiceRaw(node, source), source);
}

function parseChoiceRaw(node: any, source: string): Choice | null {
  const cases: Choice["cases"] = [];
  let kind: Choice["kind"] | null = null;
  let selector: any = null;
  let selectorText: string | null = null;
  let cur = node;
  while (cur?.type === "ConditionalExpression") {
    const t = cur.test;
    if (t?.type !== "BinaryExpression" || (t.operator !== "===" && t.operator !== "!==")) return null;
    const isLit = (x: any) => x?.type === "NumericLiteral" || x?.type === "StringLiteral";
    let sel: any;
    let lit: any;
    if (valueNameOf(t.left) !== null && isLit(t.right)) [sel, lit] = [t.left, t.right];
    else if (valueNameOf(t.right) !== null && isLit(t.left)) [sel, lit] = [t.right, t.left];
    else return null;
    const k: Choice["kind"] | null =
      lit.type === "NumericLiteral" && Number.isInteger(lit.value) && lit.value >= 0
        ? "plural"
        : lit.type === "StringLiteral" && /^[A-Za-z0-9_]+$/.test(lit.value) && lit.value !== "other"
          ? "select"
          : null;
    if (!k || (kind && kind !== k)) return null;
    kind = k;
    const text = source.slice(sel.start, sel.end);
    if (selectorText !== null && text !== selectorText) return null;
    if (selectorText === null) {
      selector = sel;
      selectorText = text;
    }
    const key = k === "plural" ? `=${lit.value}` : lit.value;
    if (cases.some((c) => c.key === key)) return null;
    if (t.operator === "!==") {
      // Only the simple flipped form: `n !== 1 ? plural : singular`.
      if (cases.length > 0 || cur.consequent?.type === "ConditionalExpression" || cur.alternate?.type === "ConditionalExpression") {
        return null;
      }
      cases.push({ key, branch: cur.alternate }, { key: "other", branch: cur.consequent });
      return { kind, selector, selectorText, cases };
    }
    cases.push({ key, branch: cur.consequent });
    cur = cur.alternate;
  }
  if (cases.length === 0 || !kind || selectorText === null) return null;
  cases.push({ key: "other", branch: cur });
  return { kind, selector, selectorText, cases };
}

/** The ICU argument name for a choice selector (kept stable with the F7 plural naming). */
function choiceArgName(choice: Choice): string {
  // i18next pluralizes on the option named `count`, whatever the variable is.
  if (!activeIcu && choice.kind === "plural") return "count";
  if (choice.selector.type === "Identifier") return icuArgName(choice.selector.name);
  return choice.kind === "plural" ? "count" : icuArgName(valueNameOf(choice.selector) ?? "value");
}

/**
 * Elements whose contents are code or markup, never copy: translating
 * `<style jsx>{`…`}</style>` breaks styled-jsx, and CSS/JS/commands must not be
 * machine-translated (audit A3-3). (An inline `<code>` inside a sentence still
 * travels inside that sentence's rich message.)
 */
const NON_COPY_ELEMENTS = new Set([
  "style",
  "script",
  "pre",
  "code",
  "kbd",
  "samp",
]);

/**
 * react-i18next / next-i18next / next-translate `<Trans>` components bound in the
 * file being recorded (named, aliased or via a namespace import). Their children
 * ARE the translation's markup mapping (<1>…</1> by child index) — rewriting them
 * shifts the indexes (audit A3-10). Matched by IMPORT, not by name: a project's
 * own component called Trans is ordinary copy (R12 review). Set per file by
 * recordCandidates (synchronous).
 */
const I18N_TRANS_MODULES = new Set(["react-i18next", "next-i18next", "next-translate/Trans", "next-translate"]);
const I18N_TRANS_NAMES = new Set(["Trans", "TransWithoutContext"]);
let activeTrans: { locals: Set<string>; namespaces: Set<string> } = { locals: new Set(), namespaces: new Set() };

function collectI18nTrans(program: any): { locals: Set<string>; namespaces: Set<string> } {
  const locals = new Set<string>();
  const namespaces = new Set<string>();
  for (const stmt of program?.body ?? []) {
    if (stmt.type !== "ImportDeclaration" || !I18N_TRANS_MODULES.has(stmt.source.value)) continue;
    for (const sp of stmt.specifiers) {
      const imported = sp.imported?.name ?? sp.imported?.value;
      if (sp.type === "ImportSpecifier" && I18N_TRANS_NAMES.has(imported)) locals.add(sp.local.name);
      else if (sp.type === "ImportDefaultSpecifier" && stmt.source.value === "next-translate/Trans") locals.add(sp.local.name);
      else if (sp.type === "ImportNamespaceSpecifier" || sp.type === "ImportDefaultSpecifier") namespaces.add(sp.local.name);
    }
  }
  return { locals, namespaces };
}

/** Is this JSX element name an i18n-library <Trans>? */
function isI18nTrans(name: any): boolean {
  if (name?.type === "JSXIdentifier") return activeTrans.locals.has(name.name);
  return (
    name?.type === "JSXMemberExpression" &&
    name.object?.type === "JSXIdentifier" &&
    activeTrans.namespaces.has(name.object.name) &&
    I18N_TRANS_NAMES.has(name.property?.name)
  );
}

/** Does an element's own text (direct children) contain i18next nesting syntax `$t(`? */
function hasNestingSyntax(node: any): boolean {
  return (node?.children ?? []).some(
    (c: any) =>
      (c.type === "JSXText" && c.value.includes("$t(")) ||
      (c.type === "JSXExpressionContainer" && (staticStringValue(c.expression) ?? "").includes("$t(")),
  );
}

/** Is `path` inside one of NON_COPY_ELEMENTS (as a child, attribute value or deeper)? */
function insideNonCopyElement(path: any): boolean {
  for (let p = path.parentPath; p; p = p.parentPath) {
    if (p.node?.type === "JSXElement") {
      const name = p.node.openingElement?.name;
      if (name?.type === "JSXIdentifier" && NON_COPY_ELEMENTS.has(name.name)) return true;
      if (isI18nTrans(name)) return true;
    }
  }
  return false;
}

/** Inline line-break elements that may sit inside a sentence (`<br />`). */
const VOID_INLINE = new Set(["br", "wbr"]);

type RunTok =
  | { kind: "text"; text: string; content: boolean; translatable: boolean }
  | { kind: "interp"; baseName: string; expr: any }
  | { kind: "tag"; node: any; tag: string; voidTag: boolean; inner: RunTok[] }
  | { kind: "choice"; choice: Choice; branches: RunTok[][] }
  | { kind: "pound" }
  | { kind: "skip" };

/** One choice branch as run tokens: a string, or a template whose values are liftable. */
function branchToks(branch: any, choice: Choice, source: string): RunTok[] | null {
  const textTok = (text: string): RunTok => ({
    kind: "text",
    text,
    content: text.trim().length > 0,
    translatable: isTranslatableString(text.trim()),
  });
  if (branch?.type === "StringLiteral") return [textTok(branch.value)];
  if (branch?.type !== "TemplateLiteral") return null;
  const out: RunTok[] = [];
  branch.quasis.forEach((q: any, i: number) => {
    out.push(textTok(q.value.cooked ?? q.value.raw));
    const expr = branch.expressions[i];
    if (!expr) return;
    if (choice.kind === "plural" && source.slice(expr.start, expr.end) === choice.selectorText) {
      out.push({ kind: "pound" });
      return;
    }
    const baseName = valueInterpName(expr);
    out.push(baseName === null ? (null as unknown as RunTok) : { kind: "interp", baseName, expr });
  });
  return out.some((t) => t === null) ? null : out;
}

/** Classify one `{…}` child: comment, static text, a liftable value, or (with ICU
 *  choices on) a plural/select ternary — null bails. */
function exprTok(child: any, source = "", choices = false): RunTok | null {
  const expr = child.expression;
  if (choices && expr?.type === "ConditionalExpression") {
    const choice = parseChoice(expr, source);
    if (!choice) return null;
    const branches: RunTok[][] = [];
    for (const c of choice.cases) {
      const toks = branchToks(c.branch, choice, source);
      if (!toks) return null;
      branches.push(toks);
    }
    return { kind: "choice", choice, branches };
  }
  if (expr?.type === "JSXEmptyExpression") return { kind: "skip" }; // {/* comment */}
  const literal = staticStringValue(expr);
  if (literal !== null) {
    return {
      kind: "text",
      text: literal,
      content: literal.trim().length > 0,
      translatable: isTranslatableString(literal.trim()),
    };
  }
  const baseName = valueInterpName(expr);
  return baseName === null ? null : { kind: "interp", baseName, expr };
}

/**
 * Classify one direct child of a would-be run. Returns null when the child makes
 * the run impossible (→ fall back to per-node extraction, no regression):
 * a non-liftable expression, a fragment/spread, nested markup, a member tag, or —
 * without rich text — any element at all.
 */
function runTok(child: any, allowTags: boolean, source = "", choices = false): RunTok | null {
  // An i18n <Trans> owns its own message — never absorbed into a sentence.
  if (child.type === "JSXElement" && isI18nTrans(child.openingElement?.name)) return null;
  if (child.type === "JSXText") {
    const text = cleanJsxText(child.value);
    return {
      kind: "text",
      text,
      content: child.value.trim().length > 0,
      translatable: isTranslatableString(child.value.trim()),
    };
  }
  if (child.type === "JSXExpressionContainer") return exprTok(child, source, choices);
  if (child.type !== "JSXElement" || !allowTags) return null;

  const nameNode = child.openingElement.name;
  if (nameNode?.type !== "JSXIdentifier" || typeof nameNode.name !== "string") return null;
  const tag = nameNode.name;
  // A tag name ICU's parser rejects (e.g. `My$Link`) can't be a rich placeholder.
  if (!/^[A-Za-z][\w.-]*$/.test(tag)) return null;
  if (child.openingElement.selfClosing) {
    return VOID_INLINE.has(tag) ? { kind: "tag", node: child, tag, voidTag: true, inner: [] } : null;
  }
  // A simple inline element: text, static strings and liftable values only.
  const inner: RunTok[] = [];
  let hasContent = false;
  for (const c of child.children ?? []) {
    const tok = c.type === "JSXText" ? runTok(c, false) : c.type === "JSXExpressionContainer" ? exprTok(c) : null;
    if (!tok) return null;
    if ((tok.kind === "text" && tok.text.trim()) || tok.kind === "interp") hasContent = true;
    inner.push(tok);
  }
  if (!hasContent) return null;
  return { kind: "tag", node: child, tag, voidTag: false, inner };
}

interface JsxRun {
  /** The children this run was built from (first child start .. last child end). */
  regionStart: number;
  regionEnd: number;
  role: "jsx-compound" | "jsx-rich";
  message: string;
  interpolations: NonNullable<Candidate["interpolations"]>;
  richTags: RichTag[];
  start: number;
  end: number;
}

interface RichTag {
  name: string; // disambiguated ICU tag placeholder (a, a2, strong, …)
  openStart: number; // byte range of the opening tag, e.g. `<a href="/x">` (whole element if void)
  openEnd: number;
  elementName: string; // the real tag name, for the render function's closing tag
  /** A void element (`<br />`): rendered by `() => <br />`, no chunks. */
  voidTag?: boolean;
}

/**
 * If a JSX element/fragment's DIRECT children form ONE sentence — text (incl.
 * Prettier's `{" "}` and other static strings), liftable values (`{name}`,
 * `{formatDate(d)}`), and, with rich text, simple inline elements (`<a>…</a>`,
 * `<strong>{actor}</strong>`) and `<br />` — assemble one ICU message and return
 * the overwrite span: role `jsx-compound` without markup (`t()`), `jsx-rich`
 * with it (`t.rich`). Returns null (fall back to per-node extraction) when any
 * child can't be represented, when the children are plain text only (the
 * JSXText path handles that), or when no direct text is translatable (a block
 * wrapper — its inner element forms its own run).
 */
function jsxRun(
  node: any,
  source: string,
  icu: boolean,
  allowTags: boolean,
  choices = false,
): JsxRun | null {
  return jsxRunOf(node?.children ?? [], source, icu, allowTags, choices);
}

/**
 * When an element's children can't form ONE run because some child can't be
 * part of a sentence (a block, a nested choice, a component), the stretches of
 * children BETWEEN those separators may each still be a sentence:
 *   <li><strong>{actor}</strong> deployed {n === 1 ? …} to production.<span>…</span></li>
 * Returns one run per such stretch (the separators are visited on their own).
 */
function jsxSegmentRuns(
  node: any,
  source: string,
  icu: boolean,
  allowTags: boolean,
  choices = false,
): JsxRun[] {
  const children: any[] = node?.children ?? [];
  const segments: any[][] = [[]];
  let separated = false;
  for (const child of children) {
    if (runTok(child, allowTags, source, choices)) segments[segments.length - 1].push(child);
    else {
      separated = true;
      segments.push([]);
    }
  }
  if (!separated) return [];
  const runs: JsxRun[] = [];
  for (const seg of segments) {
    const run = seg.length > 0 ? jsxRunOf(seg, source, icu, allowTags, choices) : null;
    if (run) runs.push(run);
  }
  return runs;
}

function jsxRunOf(
  children: any[],
  source: string,
  icu: boolean,
  allowTags: boolean,
  choices = false,
): JsxRun | null {
  if (children.length === 0) return null;

  const toks: RunTok[] = [];
  for (const child of children) {
    const tok = runTok(child, allowTags, source, choices);
    if (!tok) return null;
    toks.push(tok);
  }

  const isContent = (t: RunTok) => (t.kind === "text" ? t.content : t.kind !== "skip");
  const firstIdx = toks.findIndex(isContent);
  let lastIdx = -1;
  for (let i = toks.length - 1; i >= 0; i--) {
    if (isContent(toks[i])) {
      lastIdx = i;
      break;
    }
  }
  if (firstIdx < 0) return null;
  const body = toks.slice(firstIdx, lastIdx + 1);

  let interpCount = 0;
  let tagCount = 0;
  let literalTexts = 0;
  let contentCount = 0;
  let translatable = 0;
  const choiceToks: Array<Extract<RunTok, { kind: "choice" }>> = [];
  for (let i = firstIdx; i <= lastIdx; i++) {
    const t = toks[i];
    if (isContent(t)) contentCount++;
    if (t.kind === "interp") interpCount++;
    else if (t.kind === "tag") tagCount++;
    else if (t.kind === "choice") choiceToks.push(t);
    else if (t.kind === "text") {
      if (t.translatable) translatable++;
      if (children[i].type === "JSXExpressionContainer") literalTexts++;
    }
  }

  // i18next isn't ICU: a literal `{`/`}` in joined text would read as a placeholder.
  if (!icu && i18nextUnsafe(body)) return null;

  // At most one choice per sentence (its branches are strings/templates, so any
  // markup is in the shared prefix/suffix and repeats in every branch).
  const choiceTok = choiceToks[0];
  if (choiceToks.length > 1) return null;
  if (choiceTok) {
    // A choice standing alone is the ConditionalExpression visitor's (F7 plural);
    // here it must share the sentence with text.
    if (contentCount < 2) return null;
    const branchText = choiceTok.branches.some((b) => b.some((t) => t.kind === "text" && t.translatable));
    if (translatable === 0 && !branchText) return null;
    if (!choiceJoinable(body, choiceTok, source)) return null;
  } else {
    if (translatable === 0) return null; // only placeholders / tags / punctuation
    // Plain text only: a lone text node is the JSXText path's; text joined by
    // static strings (`agree{" "}to our terms`) is one message.
    if (interpCount === 0 && tagCount === 0 && (literalTexts === 0 || contentCount < 2)) return null;
  }

  const firstChild = children[firstIdx];
  const lastChild = children[lastIdx];
  const start =
    firstChild.type === "JSXText" ? firstChild.start + jsxTextEdges(firstChild, source).leading : firstChild.start;
  const end =
    lastChild.type === "JSXText" ? lastChild.end - jsxTextEdges(lastChild, source).trailing : lastChild.end;

  const { message, interpolations, richTags } = renderRun(body, choiceTok, source, icu);

  return {
    regionStart: children[0].start,
    regionEnd: children[children.length - 1].end,
    role: tagCount > 0 ? "jsx-rich" : "jsx-compound",
    message,
    interpolations,
    richTags,
    start,
    end,
  };
}

type ChoiceTok = Extract<RunTok, { kind: "choice" }>;

/**
 * i18next text is literal, so a joined message can't carry a literal `{`/`}`
 * (read as a placeholder) — nor, in a plural, a `#` (written as {{count}}).
 * Scans text everywhere: inside tags and choice branches too.
 */
function i18nextUnsafe(list: RunTok[]): boolean {
  const plural = list.some((t) => t.kind === "choice" && t.choice.kind === "plural");
  const bad = (l: RunTok[]): boolean =>
    l.some(
      (t) =>
        (t.kind === "text" && (/[{}]/.test(t.text) || (plural && t.text.includes("#")))) ||
        (t.kind === "tag" && bad(t.inner)) ||
        (t.kind === "choice" && t.branches.some(bad)),
    );
  return bad(list);
}

/** Is the value `sel` rendered in `list` — directly or inside inline markup
 *  (`<strong>{count}</strong>`, audit A3-13)? */
function shows(list: RunTok[], sel: string, source: string): boolean {
  return list.some(
    (t) =>
      (t.kind === "interp" && source.slice(t.expr.start, t.expr.end) === sel) ||
      (t.kind === "tag" && shows(t.inner, sel, source)),
  );
}

/**
 * May this choice join the sentence `body`? A plural needs evidence its selector
 * is a COUNT, and no value may be used only inside one branch.
 */
function choiceJoinable(body: RunTok[], choiceTok: ChoiceTok, source: string): boolean {
  if (choiceTok.choice.kind === "plural") {
    // Evidence the selector is a COUNT: it's rendered — beside the ternary
    // (`{count} {count === 1 ? …}`) or as `${n}` in a branch. Otherwise
    // `rank === 1 ? "first" : "runner-up"` would be mistaken for a plural.
    const sel = choiceTok.choice.selectorText;
    const shown =
      shows(body, sel, source) ||
      choiceTok.branches.some((b) => b.some((t) => t.kind === "pound"));
    if (!shown) return false;
  }
  // A value used inside ONE branch only runs when that branch is taken
  // (`kind === "error" ? \`failed: ${state.error.message}\` : …`). Lifting it into
  // the values object would evaluate it unconditionally — losing TS narrowing,
  // or crashing on null. Only the selector, or a value also shown outside the
  // choice, may appear in a branch.
  const outside = new Set<string>();
  const gather = (list: RunTok[]) => {
    for (const t of list) {
      if (t.kind === "interp") outside.add(source.slice(t.expr.start, t.expr.end));
      else if (t.kind === "tag") gather(t.inner);
    }
  };
  gather(body.filter((t) => t !== choiceTok));
  for (const b of choiceTok.branches) {
    for (const t of b) {
      if (t.kind !== "interp") continue;
      const text = source.slice(t.expr.start, t.expr.end);
      if (text !== choiceTok.choice.selectorText && !outside.has(text)) return false;
    }
  }
  return true;
}

/**
 * Render a sentence's tokens (text, values, inline tags, at most one choice) to
 * one ICU message, naming every value and tag. Shared by JSX runs and template
 * literals (audit A3-12).
 */
function renderRun(
  body: RunTok[],
  choiceTok: ChoiceTok | undefined,
  source: string,
  icu: boolean,
): { message: string; interpolations: NonNullable<Candidate["interpolations"]>; richTags: RichTag[] } {
  // Name every value in document order (the choice selector first, so a sibling
  // `{count}` shares its name); identical expression text shares one name.
  const raws: RawInterp[] = [];
  if (choiceTok) {
    const sel = choiceTok.choice.selector;
    raws.push({ baseName: choiceArgName(choiceTok.choice), exprStart: sel.start, exprEnd: sel.end });
  }
  const collect = (list: RunTok[]) => {
    for (const t of list) {
      if (t.kind === "interp") raws.push({ baseName: t.baseName, exprStart: t.expr.start, exprEnd: t.expr.end });
      else if (t.kind === "tag") collect(t.inner);
      else if (t.kind === "choice") t.branches.forEach(collect);
    }
  };
  collect(body);
  const { names, interpolations } = assignInterpNames(raws, source, icu ? undefined : I18NEXT_OPTION_NAMES);
  const nameOf = new Map<string, string>();
  raws.forEach((r, i) => nameOf.set(source.slice(r.exprStart, r.exprEnd), names[i]));

  // Tag names must also avoid value names: next-intl keys both in ONE object.
  const used = new Set(interpolations.map((i) => i.name));
  const richTags: RichTag[] = [];
  // One name per ELEMENT: a choice renders the shared prefix/suffix once per
  // branch, and the same <a> must be the same tag (and one render fn) in each.
  const tagNameOf = new Map<any, string>();

  // Render a token list. Adjacent text segments are MERGED before escaping, since
  // the ICU apostrophe rule depends on the next character of the final message.
  // Inside a plural, `#` is syntax too, and the count itself renders as `#`.
  const render = (list: RunTok[], tailIsSyntax: boolean, pluralSel?: string): string => {
    const extra = pluralSel !== undefined ? "#" : undefined;
    let out = "";
    let pending: string | null = null;
    const flush = (nextIsSyntax: boolean) => {
      if (pending === null) return;
      out += icu ? escapeIcuText(pending, { after: nextIsSyntax, extra }) : pending;
      pending = null;
    };
    for (const t of list) {
      if (t.kind === "skip") continue;
      if (t.kind === "text") {
        pending = (pending ?? "") + t.text;
        continue;
      }
      flush(true);
      if (t.kind === "pound") {
        out += "#";
      } else if (t.kind === "interp") {
        const text = source.slice(t.expr.start, t.expr.end);
        out += pluralSel !== undefined && text === pluralSel ? "#" : `{${nameOf.get(text)}}`;
      } else if (t.kind === "tag") {
        let tagName = tagNameOf.get(t.node);
        if (tagName === undefined) {
          tagName = t.tag;
          for (let n = 2; used.has(tagName); n++) tagName = `${t.tag}${n}`;
          used.add(tagName);
          tagNameOf.set(t.node, tagName);
          const opening = t.node.openingElement;
          richTags.push({
            name: tagName,
            openStart: t.voidTag ? t.node.start : opening.start,
            openEnd: t.voidTag ? t.node.end : opening.end,
            elementName: t.tag,
            ...(t.voidTag ? { voidTag: true } : {}),
          });
        }
        // `<br></br>`: the runtime parser has no self-closing tags.
        out += `<${tagName}>${render(t.inner, true, pluralSel)}</${tagName}>`;
      }
    }
    flush(tailIsSyntax);
    return out;
  };

  let message: string;
  if (choiceTok) {
    // The WHOLE sentence goes in every branch, so a translator can reorder it.
    const { choice, branches } = choiceTok;
    const at = body.indexOf(choiceTok);
    const before = body.slice(0, at);
    const after = body.slice(at + 1);
    const argName = nameOf.get(choice.selectorText)!;
    const pluralSel = choice.kind === "plural" ? choice.selectorText : undefined;
    const arms = choice.cases.map(
      (c, i) => `${c.key} {${render([...before, ...branches[i], ...after], true, pluralSel)}}`,
    );
    message = `{${argName}, ${choice.kind}, ${arms.join(" ")}}`;
  } else {
    message = render(body, false);
  }
  return { message, interpolations, richTags };
}

interface PluralRun {
  message: string;
  countName: string;
  countStart: number;
  countEnd: number;
  start: number;
  end: number;
}

/**
 * Escape LITERAL text for an ICU plural sub-message: double apostrophes, then quote
 * each syntax char (`{ } # <`) so it renders literally. Without this a literal `#`
 * (e.g. "#channel") would be read as the formatted count, and `{` / `}` as an
 * argument. The intentional `#` for the count is inserted separately, unescaped.
 */

/**
 * Render one ternary branch to ICU plural sub-message text: a StringLiteral is its
 * (ICU-escaped) value; a TemplateLiteral is its (escaped) cooked text with every
 * `${count}` replaced by a raw `#`. Returns null (→ the whole plural bails) when
 * the branch is neither, or interpolates anything OTHER than the count (PR1).
 * `hasCountInterp` flags whether a `#` was emitted — the plural discriminator.
 */
function pluralBranchText(
  branch: any,
  source: string,
  countText: string,
): { text: string; hasCountInterp: boolean } | null {
  // i18next text is literal (never ICU-quoted); a `{`, `}` or `#` in it would be
  // read as syntax when the catalog is written, so such a branch can't join.
  const literal = (text: string, after: boolean): string | null =>
    activeIcu ? escapeIcuText(text, { extra: "#", after }) : /[{}#]/.test(text) ? null : text;
  if (branch?.type === "StringLiteral") {
    // A branch is always followed by its closing `}` → after: true (a trailing
    // apostrophe, e.g. "users'", would otherwise open a quote) (R4 review).
    const text = literal(branch.value, true);
    return text === null ? null : { text, hasCountInterp: false };
  }
  if (branch?.type === "TemplateLiteral") {
    const { quasis, expressions } = branch;
    let text = "";
    let hasCountInterp = false;
    for (let i = 0; i < quasis.length; i++) {
      // followed by the pound `#` or the branch's closing `}`
      const part = literal(quasis[i].value.cooked ?? quasis[i].value.raw, true);
      if (part === null) return null;
      text += part;
      if (i < expressions.length) {
        if (source.slice(expressions[i].start, expressions[i].end) !== countText) return null;
        text += "#"; // the count — intentional, must stay unescaped
        hasCountInterp = true;
      }
    }
    return { text, hasCountInterp };
  }
  return null;
}

/**
 * If a ConditionalExpression is a `count === 1 ? singular : plural` pluralization,
 * assemble it into one ICU plural message `{count, plural, one {…} other {…}}` and
 * return the overwrite span + the count operand. Returns null (bail → the branches
 * fall back to per-string `conditional` extraction, no regression) when the test
 * isn't `X (=|!)== 1`, a branch isn't a string/template, a branch interpolates a
 * non-count expression, or NEITHER branch interpolates the count (the discriminator
 * that keeps `rank === 1 ? "Winner" : "Runner-up"` from being mistaken for a plural).
 */
function pluralTernary(node: any, source: string): PluralRun | null {
  if (node?.type !== "ConditionalExpression") return null;
  // Shared with sentence runs: `=== k` chains (=0 / =1 / …) and the flipped `!== 1`.
  const choice = parseChoice(node, source);
  if (!choice || choice.kind !== "plural") return null;

  const arms: string[] = [];
  let showsCount = false;
  for (const c of choice.cases) {
    const text = pluralBranchText(c.branch, source, choice.selectorText);
    if (!text) return null;
    if (text.hasCountInterp) showsCount = true;
    arms.push(`${c.key} {${text.text}}`);
  }
  if (!showsCount) return null; // `rank === 1 ? "Winner" : "Runner-up"` is not a plural

  // `{$count, plural, …}` is MALFORMED_ARGUMENT — sanitize like other placeholders.
  const countName = choiceArgName(choice);
  // `=1` (exact-1), NOT the CLDR `one` keyword: `=== 1` means exactly 1 in every
  // locale, whereas `one` also matches 21/31/… in Russian etc., which would show
  // the singular branch for those counts after translation. `=1` is faithful and
  // takes precedence over keyword categories the translator layers on `other`.
  return {
    message: `{${countName}, plural, ${arms.join(" ")}}`,
    countName,
    countStart: choice.selector.start,
    countEnd: choice.selector.end,
    start: node.start,
    end: node.end,
  };
}

/**
 * The byte region BETWEEN an element/fragment's tags — everything a run owns.
 * A run's overwrite span is narrower (it trims outer whitespace), but suppression
 * must claim the whole content region so a child text node that begins in the
 * trimmed-off leading whitespace is still recognised as "inside the run". The
 * element/fragment node itself starts before its opening tag ends, so it is never
 * contained in its own content region (never self-suppressed).
 */
function contentRegion(node: any): [number, number] {
  if (node.type === "JSXFragment") {
    return [node.openingFragment.end, node.closingFragment.start];
  }
  return [node.openingElement.end, node.closingElement?.start ?? node.end];
}

/**
 * Options for the recorder. `richText` toggles joining a run of prose + inline
 * markup into one `jsx-rich` message (applied via next-intl `t.rich()`). It is
 * next-intl-ONLY: react-i18next's `t` has no `.rich` method and its catalog can't
 * carry `<tag>` syntax, so for `i18next` projects the caller disables it and the
 * markup falls back to per-node extraction. Compound interpolation (F5) is valid
 * in both formats and is never gated here. Defaults to on.
 */
/** Roles whose message is one raw literal (escaped in record()). */
/** Roles whose replacement is an expression, so edge whitespace can sit in a template around t(). */
const EDGE_SAFE_ROLES = new Set<CandidateRole>(["jsx-attr", "jsx-expr-string", "conditional", "template"]);

const LITERAL_ROLES = new Set<CandidateRole>(["jsx-text", "jsx-attr", "jsx-expr-string", "conditional", "metadata"]);

/** Next.js App Router files whose `metadata` export Next reads. */
const NEXT_ROUTE_FILE = /(?:^|[\\/])(?:page|layout)\.(?:tsx|jsx|ts|js)$/;

/** Copy keys of a Next `Metadata` object (and of `openGraph` / `twitter`). */
const METADATA_COPY_KEYS = new Set(["title", "description"]);
/** `title: { default, absolute }` are copy; `template` ("%s | Acme") is a format. */
const METADATA_TITLE_KEYS = new Set(["default", "absolute"]);
const METADATA_NESTED = new Set(["openGraph", "twitter"]);

const METADATA_CONTEXT =
  "Page metadata: the browser-tab <title> / meta description shown in search results and link previews";

function propKey(p: any): string | undefined {
  if (p?.type !== "ObjectProperty" || p.computed) return undefined;
  if (p.key.type === "Identifier") return p.key.name;
  if (p.key.type === "StringLiteral") return p.key.value;
  return undefined;
}

function unwrapTsExpr(n: any): any {
  while (n && (n.type === "TSSatisfiesExpression" || n.type === "TSAsExpression" || n.type === "TSNonNullExpression")) {
    n = n.expression;
  }
  return n;
}

/** The copy string literals of a metadata object, in source order. */
function metadataCopyLiterals(obj: any): any[] {
  const out: any[] = [];
  const visit = (o: any, nested: boolean) => {
    for (const p of o?.properties ?? []) {
      const key = propKey(p);
      if (!key) continue;
      if (isConstAssertion(p.value)) continue; // `t("…") as const` would be TS1355
      const v = unwrapTsExpr(p.value);
      if (METADATA_COPY_KEYS.has(key) && v?.type === "StringLiteral") out.push(v);
      else if (key === "title" && v?.type === "ObjectExpression") {
        for (const tp of v.properties) {
          const tk = propKey(tp);
          if (tk && METADATA_TITLE_KEYS.has(tk) && tp.value?.type === "StringLiteral") out.push(tp.value);
        }
      } else if (!nested && METADATA_NESTED.has(key) && v?.type === "ObjectExpression") visit(v, true);
    }
  };
  visit(obj, false);
  return out;
}

export interface RecordOptions {
  /**
   * ICU-escape literal text (apostrophes that would swallow a placeholder,
   * literal { } <). next-intl ONLY — i18next text isn't ICU. Default on.
   */
  icu?: boolean;
  richText?: boolean;
  /**
   * Join a `count === 1 ? singular : plural` ternary into one ICU plural message
   * (`plural` role, applied via `t("key", { count })`). For i18next the message
   * is stored as key_one/key_other … (output/i18next-plural.ts), so only what
   * those forms can hold joins. Off → the branches fall back to per-string
   * `conditional`. Default on.
   */
  plural?: boolean;
  /**
   * The project's source locale (default "en"). i18next only: an exact `=0` /
   * `=1` text joins a plural only if that locale's i18next forms can hold it.
   * Extract and apply must pass the same value (same hashes).
   */
  sourceLocale?: string;
  /**
   * Collector: receives a message when the file fails to parse (fatally or with
   * recovered errors). A file whose strings may be missing must block `--prune`.
   */
  errors?: string[];
}

export function recordCandidates(
  source: string,
  filePath: string,
  opts: RecordOptions = {},
): Candidate[] {
  const richText = opts.richText ?? true;
  const plural = opts.plural ?? true;
  // ICU-escape literal text in every message (next-intl compiles all messages
  // with intl-messageformat). i18next isn't ICU: its text stays verbatim.
  const icu = opts.icu ?? true;
  const candidates: Candidate[] = [];

  // Byte regions already claimed by a joined run (compound or rich). Every leaf
  // visitor (JSXText / StringLiteral / TemplateLiteral) and the run-forming
  // element/fragment visitor skip a node that lies inside one, so a run's nested
  // text/attributes are never ALSO recorded as separate sites (which would
  // produce overlapping edits and make safe-write skip the whole file). Babel
  // enters a parent before its children, so the owner pushes its region before
  // any descendant is visited.
  const consumed: Array<[number, number]> = [];
  const isConsumed = (node: any): boolean =>
    consumed.some(([cs, ce]) => node.start >= cs && node.end <= ce);

  let ast;
  try {
    ast = parse(source, {
      sourceType: "module",
      plugins: ["jsx", "typescript", "decorators-legacy"],
      errorRecovery: true,
    });
  } catch (error) {
    const message = `Failed to parse ${filePath}: ${error instanceof Error ? error.message : String(error)}`;
    logger.warn(message);
    opts.errors?.push(message);
    return candidates;
  }
  const recovered = (ast as any).errors as Array<{ message: string }> | undefined;
  if (recovered && recovered.length > 0) {
    const message = `Parse errors in ${filePath}: ${recovered[0].message}`;
    logger.debug(message);
    opts.errors?.push(message);
  }

  const contextComments = collectContextComments(ast.comments);
  activeTrans = collectI18nTrans(ast.program);
  activeIcu = icu;
  activeSourceLocale = opts.sourceLocale ?? "en";

  function record(
    start: number,
    end: number,
    role: CandidateRole,
    rawValue: string,
    path: any,
    extra: {
      attribute?: string;
      attrExpressionContainer?: boolean;
      interpolations?: Candidate["interpolations"];
      richTags?: Candidate["richTags"];
      metadata?: MetadataDecl;
      autoContext?: string;
    } = {},
  ): void {
    const trimmed = rawValue.trim();
    if (!isTranslatableString(trimmed)) return;
    // i18next catalogs interpolate {{x}}, and every {x} placeholder is written as
    // {{x}} — a LITERAL brace in plain copy would turn into an interpolation and
    // its text would never render (audit A3-7). Runs, chains and templates bail
    // on braces already; plain literals are left in place too.
    if (!icu && LITERAL_ROLES.has(role) && /[{}]/.test(rawValue)) return;
    // i18next resolves `$t(key)` inside any catalog value as a NESTED
    // translation: copy that literally says "$t(" would be rewritten at
    // runtime. Leave it (a joined sentence as a whole) untranslated.
    if (!icu && rawValue.includes("$t(")) return;
    // A literal's edit replaces the WHOLE value, but the message is trimmed: keep
    // its edge whitespace outside t() (expression positions), so "New " + … still
    // renders its space (audit A3-1). JSX text and run spans are already trimmed
    // to match their message (entities included); a metadata value has no spot
    // for the space, so it is left alone.
    let edgeLead = "";
    let edgeTrail = "";
    if (trimmed !== rawValue) {
      if (role === "metadata") return;
      if (EDGE_SAFE_ROLES.has(role)) {
        edgeLead = rawValue.slice(0, rawValue.length - rawValue.trimStart().length);
        edgeTrail = rawValue.slice(rawValue.trimEnd().length);
      }
    }

    const line = path.node.loc?.start.line ?? 0;
    const column = path.node.loc?.start.column ?? 0;
    const { sanitized: plain, hadSecrets } = sanitizeForPrompt(trimmed, `${filePath}:${line}`);
    // A string that LOOKS like it holds a secret is never a site: its redacted
    // form ("[OPENAI_KEY_REDACTED]") would be shipped as the copy (audit A3-6).
    if (hadSecrets) return;
    // Single-literal roles carry raw text; run/template/plural messages were
    // escaped segment-by-segment when they were assembled.
    const sanitized = icu && LITERAL_ROLES.has(role) ? escapeIcuText(plain) : plain;

    const elementName = enclosingElementName(path);

    candidates.push({
      start,
      end,
      role,
      attribute: extra.attribute,
      attrExpressionContainer: extra.attrExpressionContainer,
      elementName,
      autoContext: extra.autoContext ?? deriveAutoContext(role, extra.attribute, elementName),
      insideComparison: detectInsideComparison(path),
      insideCall: enclosingCallName(path),
      sanitized,
      hash: hashString(sanitized),
      componentPath: enclosingComponentPath(path),
      context: resolveExplicitContext(line, column, contextComments),
      line,
      interpolations: extra.interpolations,
      richTags: extra.richTags,
      ...(extra.metadata ? { metadata: extra.metadata } : {}),
      ...(edgeLead || edgeTrail ? { edgeLead, edgeTrail } : {}),
    });
  }

  // Shared by the JSXElement and JSXFragment visitors: if this element/fragment's
  // direct children form a single joined message (compound interpolation), record
  // it as one candidate and claim its content region so the nested leaves below
  // are suppressed. A run inside an already-claimed region is skipped.
  function recordRunVisitor(path: any): void {
    if (isConsumed(path.node)) return;
    // i18next: copy saying "$t(" would be resolved as a nested key, so it isn't
    // recorded — and the REST of its sentence must not be translated around it
    // either (it split around markup into half-translated fragments).
    if (!icu && hasNestingSyntax(path.node)) {
      consumed.push(contentRegion(path.node));
      return;
    }
    const own = path.node.openingElement?.name;
    if (own?.type === "JSXIdentifier" && NON_COPY_ELEMENTS.has(own.name)) return;
    if (isI18nTrans(own)) return;
    if (insideNonCopyElement(path)) return;
    // Claim the region whenever a run FORMS (even if the message turns out not to
    // be translatable), matching the old guard: the leaves it spans belong to the
    // run and must not be recorded separately either way. Compound (no markup)
    // and rich (with markup) are mutually exclusive by the element-child test.
    // Rich text (t.rich) is next-intl-only; i18next runs never include markup.
    const run = jsxRun(path.node, source, icu, richText, plural);
    if (run) {
      consumed.push(contentRegion(path.node));
      recordRun(run, path);
      return;
    }
    // Sentences sharing the element with blocks that can't join them. Each claims
    // only the span of its own children; the separators are visited normally.
    let segments = jsxSegmentRuns(path.node, source, icu, richText, plural);
    // i18next: a ternary that can't join as a plural must still SEPARATE the
    // sentence around it, as it did before plurals were on — otherwise the whole
    // sentence fell apart into fragments (R14 review). (next-intl is unchanged.)
    if (!icu && plural && segments.length === 0) {
      const plain = jsxRun(path.node, source, icu, richText, false);
      if (plain) {
        consumed.push(contentRegion(path.node));
        recordRun(plain, path);
        return;
      }
      segments = jsxSegmentRuns(path.node, source, icu, richText, false);
    }
    for (const seg of segments) {
      consumed.push([seg.regionStart, seg.regionEnd]);
      recordRun(seg, path);
    }
  }

  function recordRun(run: JsxRun, path: any): void {
    record(run.start, run.end, run.role, run.message, path, {
      interpolations: run.interpolations,
      ...(run.role === "jsx-rich" ? { richTags: run.richTags } : {}),
    });
  }

  traverse(ast, {
    // E2-9: `export const metadata = {…}` in a Next page/layout (next-intl only —
    // applying it needs the server-side getTranslations).
    ExportNamedDeclaration(path: any) {
      if (!icu || !NEXT_ROUTE_FILE.test(filePath)) return;
      const decl = path.node.declaration;
      if (decl?.type !== "VariableDeclaration" || decl.kind !== "const" || decl.declarations.length !== 1) return;
      const d = decl.declarations[0];
      if (d.id?.type !== "Identifier" || d.id.name !== "metadata") return;
      const obj = unwrapTsExpr(d.init);
      if (obj?.type !== "ObjectExpression") return;
      const ann = d.id.typeAnnotation?.typeAnnotation;
      const info: MetadataDecl = {
        declStart: path.node.start,
        declEnd: path.node.end,
        initStart: d.init.start,
        initEnd: d.init.end,
        ...(ann ? { typeText: source.slice(ann.start, ann.end) } : {}),
      };
      for (const lit of metadataCopyLiterals(obj)) {
        record(lit.start, lit.end, "metadata", lit.value, { node: lit, parentPath: path }, {
          metadata: info,
          autoContext: METADATA_CONTEXT,
        });
      }
    },

    JSXElement(path: any) {
      recordRunVisitor(path);
    },

    JSXFragment(path: any) {
      recordRunVisitor(path);
    },

    ConditionalExpression(path: any) {
      if (!plural) return; // i18next: no inline ICU plurals → branches fall back
      if (insideNonCopyElement(path)) return; // code / markup / an i18n <Trans>
      if (isConsumed(path.node)) return;
      // Only a ternary rendered as a JSX CHILD (inside `{…}`) — not a JSX attribute
      // value or arbitrary logic — is a pluralization site.
      const parent = path.parentPath;
      if (parent?.node?.type !== "JSXExpressionContainer") return;
      const grand = parent.parentPath?.node?.type;
      if (grand !== "JSXElement" && grand !== "JSXFragment") return;
      const run = pluralTernary(path.node, source);
      if (!run) return;
      // Claim the whole ternary so its branch strings/templates aren't ALSO recorded.
      consumed.push([run.start, run.end]);
      record(run.start, run.end, "plural", run.message, path, {
        interpolations: [{ name: run.countName, exprStart: run.countStart, exprEnd: run.countEnd }],
      });
    },

    JSXText(path: any) {
      const raw: string = path.node.value;
      if (!raw.trim()) return;
      if (insideNonCopyElement(path)) return;
      // Owned by a joined run (the element/fragment visitor claimed this region);
      // it records the whole run as one message — don't also emit the fragment.
      if (isConsumed(path.node)) return;
      const { leading, trailing } = jsxTextEdges(path.node, source);
      record(
        path.node.start + leading,
        path.node.end - trailing,
        "jsx-text",
        // What React renders: newlines + indentation collapse to one space, so a
        // key never depends on indentation (audit BP-8).
        cleanJsxText(raw),
        path,
      );
    },

    StringLiteral(path: any) {
      if (isConsumed(path.node)) return; // inside a joined run (e.g. a nested tag's attribute)
      if (insideNonCopyElement(path)) return;
      if (isInsideImport(path)) return;
      if (isInsideSkippableCall(path)) return;
      // E2-4: only a literal whose value renders (or feeds an attribute) is a site.
      const sink = literalSink(path);
      if (!sink) return;

      const parent = path.parentPath;
      const parentType = parent?.node?.type;
      let role: CandidateRole = "jsx-expr-string";
      // The OWNING attribute, however the value reaches it (bare, {"x"}, ternary,
      // logical, template) — so the attribute allow-list applies to every role.
      const attribute = sink.kind === "attr" ? sink.name : undefined;
      let attrExpressionContainer = false;

      if (parentType === "JSXAttribute") {
        role = "jsx-attr";
      } else if (
        parentType === "JSXExpressionContainer" &&
        parent.parentPath?.node?.type === "JSXAttribute"
      ) {
        role = "jsx-attr";
        attrExpressionContainer = true;
      } else if (parentType === "ConditionalExpression") {
        role = "conditional";
      }

      record(path.node.start, path.node.end, role, path.node.value, path, {
        attribute,
        attrExpressionContainer,
      });
    },

    // A3-1: `"Page " + n + " of " + total` renders as ONE string — record it as one
    // message ("Page {n} of {total}") instead of literals whose edge spaces the
    // per-literal edits would drop ("Page3of5").
    BinaryExpression(path: any) {
      if (path.node.operator !== "+") return;
      if (path.parent?.type === "BinaryExpression" && path.parent.operator === "+") return; // chain top only
      if (isConsumed(path.node) || isInsideSkippableCall(path) || insideNonCopyElement(path)) return;
      const sink = literalSink(path);
      if (!sink) return;
      const ops: any[] = [];
      const flatten = (n: any) => {
        if (n.type === "BinaryExpression" && n.operator === "+" && !n.extra?.parenthesized) {
          flatten(n.left);
          ops.push(n.right);
        } else ops.push(n);
      };
      flatten(path.node);
      const text = (n: any): string | null =>
        n.type === "StringLiteral"
          ? n.value
          : n.type === "NumericLiteral"
            ? String(n.value) // folds into the text, as JS concatenation does
            : n.type === "TemplateLiteral" && n.expressions.length === 0
              ? n.quasis.map((q: any) => q.value.cooked ?? q.value.raw).join("")
              : null;
      // `a + b + " items"` adds numbers first — only a chain that is string
      // concatenation from its first '+' on is one message.
      if (text(ops[0]) === null && text(ops[1]) === null) return;
      if (!ops.some((o) => text(o) !== null && isTranslatableString(text(o)!.trim()))) return;
      if (ops.some((o) => o.type === "TemplateLiteral" && o.expressions.length > 0)) return;
      // Every value must be safe to lift: never a React node, a ternary hiding
      // English, JSX, … (then the literals fall back one by one) (R10 review).
      if (ops.some((o) => text(o) === null && valueInterpName(o) === null)) return;
      consumed.push([path.node.start, path.node.end]);

      const raws: RawInterp[] = [];
      ops.forEach((o, i) => {
        if (text(o) === null) raws.push({ baseName: valueInterpName(o) ?? `value${i}`, exprStart: o.start, exprEnd: o.end });
      });
      const { names, interpolations } = assignInterpNames(raws, source, icu ? undefined : I18NEXT_OPTION_NAMES);
      let message = "";
      let pending: string | null = null;
      let k = 0;
      const flush = (after: boolean) => {
        if (pending === null) return;
        message += icu ? escapeIcuText(pending, { after }) : pending;
        pending = null;
      };
      for (const o of ops) {
        const t = text(o);
        if (t !== null) {
          pending = (pending ?? "") + t;
          continue;
        }
        flush(true);
        message += `{${names[k++]}}`;
      }
      flush(false);
      // i18next isn't ICU: a literal brace would read as a placeholder.
      if (!icu && ops.some((o) => /[{}]/.test(text(o) ?? ""))) return;
      record(path.node.start, path.node.end, "template", message, path, {
        interpolations,
        attribute: sink.kind === "attr" ? sink.name : undefined,
      });
    },

    TemplateLiteral(path: any) {
      if (isConsumed(path.node)) return; // inside a joined run
      if (insideNonCopyElement(path)) return;
      if (isInsideSkippableCall(path)) return;
      if (path.parent?.type === "TaggedTemplateExpression") return;
      const sink = literalSink(path);
      if (!sink) return;
      const attribute = sink.kind === "attr" ? sink.name : undefined;

      const quasis = path.node.quasis;
      const expressions = path.node.expressions;

      // A whitespace-only template (`${c ? "A" : "B"}`) is not a message — let the
      // literals inside its ${} sink on their own. Otherwise the template OWNS its
      // span: claim it so a literal inside ${} (`${n === 1 ? "item" : "items"}`) is
      // not ALSO recorded — two overlapping edits made apply skip the whole file.
      // Those literals travel inside the ICU argument value instead.
      const staticText = quasis.map((q: any) => q.value.cooked ?? q.value.raw).join("");
      if (staticText.trim().length === 0) return;
      // i18next isn't ICU: a literal `{curly}` would become an interpolation (R10 review).
      if (!icu && /[{}]/.test(staticText)) return;
      consumed.push([path.node.start, path.node.end]);

      // A plural/select ternary inside the template (`${n} ${n === 1 ? "result" :
      // "results"}`) belongs IN the message — passed as a value, its words stayed
      // English in every locale (audit A3-12). Same rules as a JSX sentence.
      if (plural && expressions.some((e: any) => e.type === "ConditionalExpression")) {
        const toks: RunTok[] = [];
        let ok = true;
        quasis.forEach((q: any, i: number) => {
          const text = q.value.cooked ?? q.value.raw;
          toks.push({ kind: "text", text, content: text.trim().length > 0, translatable: isTranslatableString(text.trim()) });
          const expr = expressions[i];
          if (!expr) return;
          const tok = exprTok({ expression: expr }, source, true);
          if (!tok || tok.kind === "skip") ok = false;
          else toks.push(tok);
        });
        const choiceToks = toks.filter((t): t is ChoiceTok => t.kind === "choice");
        if (ok && choiceToks.length === 1 && (icu || !i18nextUnsafe(toks)) && choiceJoinable(toks, choiceToks[0], source)) {
          const { message, interpolations } = renderRun(toks, choiceToks[0], source, icu);
          record(path.node.start, path.node.end, "template", message, path, { interpolations, attribute });
          return;
        }
      }

      // Disambiguate names the same way the compound path does, so two distinct
      // expressions sharing a leaf (e.g. `${a.id} / ${b.id}`) never collapse to
      // one value at apply time.
      const raws: RawInterp[] = expressions.map((expr: any, i: number) => ({
        baseName:
          expr.type === "Identifier"
            ? expr.name
            : expr.type === "MemberExpression" && expr.property?.type === "Identifier"
              ? expr.property.name
              : `expr${i}`,
        exprStart: expr.start,
        exprEnd: expr.end,
      }));
      const { names, interpolations } = assignInterpNames(raws, source, icu ? undefined : I18NEXT_OPTION_NAMES);

      let fullText = "";
      for (let i = 0; i < quasis.length; i++) {
        const quasi = quasis[i].value.cooked ?? quasis[i].value.raw;
        fullText += icu
          ? escapeIcuText(quasi, { after: i < expressions.length })
          : quasi;
        if (i < expressions.length) fullText += `{${names[i]}}`;
      }

      record(path.node.start, path.node.end, "template", fullText, path, {
        interpolations,
        attribute,
      });
    },
  });

  return candidates;
}
