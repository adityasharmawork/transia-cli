import { parse } from "@babel/parser";
import type { Comment } from "@babel/types";
import { isTranslatableString } from "./filters.js";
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
  | "plural";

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
  richTags?: { name: string; openStart: number; openEnd: number; elementName: string }[];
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
function assignInterpNames(
  raws: RawInterp[],
  source: string,
): { names: string[]; interpolations: NonNullable<Candidate["interpolations"]> } {
  const nameByExpr = new Map<string, string>();
  const used = new Set<string>();
  const names: string[] = [];
  const interpolations: NonNullable<Candidate["interpolations"]> = [];
  for (const r of raws) {
    const exprText = source.slice(r.exprStart, r.exprEnd);
    let name = nameByExpr.get(exprText);
    if (name === undefined) {
      const base = icuArgName(r.baseName); // `{$total}` is invalid ICU (BP-6)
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

interface CompoundRun {
  message: string;
  interpolations: NonNullable<Candidate["interpolations"]>;
  start: number;
  end: number;
}

/**
 * If a JSX element/fragment's DIRECT children form a single translatable
 * message — real text interleaved with simple `{identifier}`/`{member}`
 * interpolations and NO nested elements — assemble it into one ICU message with
 * `{name}` placeholders and return the overwrite span. Returns null otherwise:
 *   - pure text (no interpolation) → the per-node JSXText path handles it;
 *   - a nested JSX element present → rich text, deferred to F4;
 *   - any non-simple expression (call/ternary/literal/…) → fall back, so we
 *     never truncate differently than today or invent a bad placeholder.
 * `{/* … *\/}` comment containers are ignored (neither counted nor disqualifying).
 */
function jsxCompoundRun(node: any, source: string, icu = true): CompoundRun | null {
  const children: any[] = node?.children ?? [];
  if (children.length === 0) return null;

  let exprCount = 0;
  let translatableTextCount = 0;

  for (const child of children) {
    const t = child.type;
    if (t === "JSXText") {
      if (isTranslatableString(child.value.trim())) translatableTextCount++;
      continue;
    }
    if (t === "JSXExpressionContainer") {
      const expr = child.expression;
      if (expr?.type === "JSXEmptyExpression") continue; // {/* comment */}
      if (simpleInterpName(expr) === null) return null; // complex expr → not F5
      exprCount++;
      continue;
    }
    return null; // JSXElement / JSXFragment / spread / etc. → not F5
  }

  if (exprCount === 0) return null; // pure text → existing JSXText path
  if (translatableTextCount === 0) return null; // only placeholders/punctuation

  const isContent = (child: any): boolean => {
    if (child.type === "JSXText") return child.value.trim().length > 0;
    if (child.type === "JSXExpressionContainer")
      return child.expression?.type !== "JSXEmptyExpression";
    return false;
  };
  const firstIdx = children.findIndex(isContent);
  let lastIdx = -1;
  for (let i = children.length - 1; i >= 0; i--) {
    if (isContent(children[i])) {
      lastIdx = i;
      break;
    }
  }
  if (firstIdx < 0 || lastIdx < firstIdx) return null;

  // Span: the first/last content child, trimming only the OUTER whitespace so
  // surrounding indentation stays in the source, outside the `{t()}`.
  const firstChild = children[firstIdx];
  const lastChild = children[lastIdx];
  const start =
    firstChild.type === "JSXText"
      ? firstChild.start + jsxTextEdges(firstChild, source).leading
      : firstChild.start;
  const end =
    lastChild.type === "JSXText"
      ? lastChild.end - jsxTextEdges(lastChild, source).trailing
      : lastChild.end;

  // Message: render each text node the way React does; expressions become
  // `{name}` placeholders with names disambiguated by expression text.
  const raws: RawInterp[] = [];
  const tokens: Array<{ text: string } | { expr: true }> = [];
  for (let i = firstIdx; i <= lastIdx; i++) {
    const child = children[i];
    if (child.type === "JSXText") {
      tokens.push({ text: cleanJsxText(child.value) });
    } else if (child.type === "JSXExpressionContainer") {
      const expr = child.expression;
      if (expr?.type === "JSXEmptyExpression") continue; // comment between words
      raws.push({ baseName: simpleInterpName(expr)!, exprStart: expr.start, exprEnd: expr.end });
      tokens.push({ expr: true });
    }
  }

  const { names, interpolations } = assignInterpNames(raws, source);
  let message = "";
  let k = 0;
  for (let ti = 0; ti < tokens.length; ti++) {
    const tok = tokens[ti];
    if ("text" in tok) {
      // ICU-escape the literal text; an edge touching a placeholder counts as a
      // syntax neighbour, so "delete '{name}'" keeps its quotes (BP-5).
      message += icu
        ? escapeIcuText(tok.text, { after: ti < tokens.length - 1 && !("text" in tokens[ti + 1]) })
        : tok.text;
    } else {
      message += `{${names[k++]}}`;
    }
  }

  return { message, interpolations, start, end };
}

interface RichTag {
  name: string; // disambiguated ICU tag placeholder (a, a2, strong, …)
  openStart: number; // byte range of the opening tag, e.g. `<a href="/x">`
  openEnd: number;
  elementName: string; // the real tag name, for the render function's closing tag
}

interface RichRun {
  message: string;
  interpolations: NonNullable<Candidate["interpolations"]>;
  richTags: RichTag[];
  start: number;
  end: number;
}

/**
 * A "simple inline element" for rich text (PR1 scope): a non-self-closing
 * JSXElement with a plain identifier tag (`<a>`, `<strong>`, …) whose children
 * are PLAIN TEXT ONLY — no nested elements, no expressions — and non-empty after
 * cleaning. Returns its tag name and cleaned inner text, or null when it is not
 * simple (self-closing/void, member/namespaced tag, nested markup, an expression
 * child, or empty). Anything that returns null makes the whole rich run bail, so
 * we fall back to today's per-node behaviour with no regression. (Void elements
 * and deeper nesting are explicit follow-ups.)
 */
function simpleInlineElement(node: any): { tag: string; innerText: string } | null {
  if (node.type !== "JSXElement") return null;
  if (node.openingElement.selfClosing) return null;
  const nameNode = node.openingElement.name;
  if (nameNode?.type !== "JSXIdentifier" || typeof nameNode.name !== "string") return null;
  let innerText = "";
  for (const child of node.children ?? []) {
    if (child.type === "JSXText") {
      innerText += cleanJsxText(child.value);
      continue;
    }
    return null; // nested element / expression / spread → not a simple inline element
  }
  if (innerText.trim().length === 0) return null;
  return { tag: nameNode.name, innerText };
}

/**
 * If a JSX element/fragment's DIRECT children mix prose with inline markup —
 * real text, simple `{identifier}`/`{member}` interpolations (reused from F5),
 * and one or more SIMPLE INLINE ELEMENTS — assemble them into one ICU message
 * with `<tag>…</tag>` placeholders and return the overwrite span plus the markup
 * tags (for `t.rich`). Returns null (fall back, no regression) when:
 *   - no inline element is present → compound/plain-text territory;
 *   - no translatable direct text is present → a block wrapper; it recurses and
 *     the inner element forms its own run;
 *   - any child is a non-simple expression, a non-simple inline element (void,
 *     nested markup, member tag, expression child), a fragment, or a spread.
 */
function jsxRichRun(node: any, source: string): RichRun | null {
  const children: any[] = node?.children ?? [];
  if (children.length === 0) return null;

  let translatableTextCount = 0;
  let inlineElementCount = 0;

  for (const child of children) {
    const t = child.type;
    if (t === "JSXText") {
      if (isTranslatableString(child.value.trim())) translatableTextCount++;
      continue;
    }
    if (t === "JSXExpressionContainer") {
      const expr = child.expression;
      if (expr?.type === "JSXEmptyExpression") continue; // {/* comment */}
      if (simpleInterpName(expr) === null) return null; // complex expr → bail
      continue;
    }
    if (t === "JSXElement") {
      if (simpleInlineElement(child) === null) return null; // not simple inline → bail
      inlineElementCount++;
      continue;
    }
    return null; // JSXFragment / JSXSpreadChild / etc. → bail
  }

  if (inlineElementCount === 0) return null; // no markup → not rich
  if (translatableTextCount === 0) return null; // just tags/placeholders → leave alone

  const isContent = (child: any): boolean => {
    if (child.type === "JSXText") return child.value.trim().length > 0;
    if (child.type === "JSXExpressionContainer")
      return child.expression?.type !== "JSXEmptyExpression";
    return child.type === "JSXElement";
  };
  const firstIdx = children.findIndex(isContent);
  let lastIdx = -1;
  for (let i = children.length - 1; i >= 0; i--) {
    if (isContent(children[i])) {
      lastIdx = i;
      break;
    }
  }
  if (firstIdx < 0 || lastIdx < firstIdx) return null;

  // Span: trim only the OUTER whitespace of edge text nodes, like the compound
  // path; an element child's content edges are its own node.start / node.end.
  const firstChild = children[firstIdx];
  const lastChild = children[lastIdx];
  const start =
    firstChild.type === "JSXText"
      ? firstChild.start + jsxTextEdges(firstChild, source).leading
      : firstChild.start;
  const end =
    lastChild.type === "JSXText"
      ? lastChild.end - jsxTextEdges(lastChild, source).trailing
      : lastChild.end;

  // Pass 1: name the interpolations (identical expr text shares one name).
  const raws: RawInterp[] = [];
  for (let i = firstIdx; i <= lastIdx; i++) {
    const child = children[i];
    if (
      child.type === "JSXExpressionContainer" &&
      child.expression?.type !== "JSXEmptyExpression"
    ) {
      raws.push({
        baseName: simpleInterpName(child.expression)!,
        exprStart: child.expression.start,
        exprEnd: child.expression.end,
      });
    }
  }
  const { names: interpNames, interpolations } = assignInterpNames(raws, source);

  // Pass 2: build the message. Each inline element gets a UNIQUE tag name that
  // also avoids the interpolation names — next-intl keys markup tags and value
  // placeholders in the SAME object, so a shared name would clobber one.
  const used = new Set(interpolations.map((i) => i.name));
  const richTags: RichTag[] = [];
  let message = "";
  let interpK = 0;
  for (let i = firstIdx; i <= lastIdx; i++) {
    const child = children[i];
    if (child.type === "JSXText") {
      const isSyntax = (c: any) =>
        !!c && (c.type === "JSXElement" || (c.type === "JSXExpressionContainer" && c.expression?.type !== "JSXEmptyExpression"));
      message += escapeIcuText(cleanJsxText(child.value), {
        after: i < lastIdx && isSyntax(children[i + 1]),
      });
    } else if (child.type === "JSXExpressionContainer") {
      if (child.expression?.type === "JSXEmptyExpression") continue;
      message += `{${interpNames[interpK++]}}`;
    } else if (child.type === "JSXElement") {
      const simple = simpleInlineElement(child)!;
      let tagName = simple.tag;
      for (let n = 2; used.has(tagName); n++) tagName = `${simple.tag}${n}`;
      used.add(tagName);
      richTags.push({
        name: tagName,
        openStart: child.openingElement.start,
        openEnd: child.openingElement.end,
        elementName: simple.tag,
      });
      message += `<${tagName}>${escapeIcuText(simple.innerText, { after: true })}</${tagName}>`;
    }
  }

  return { message, interpolations, richTags, start, end };
}

interface PluralRun {
  message: string;
  countName: string;
  countStart: number;
  countEnd: number;
  start: number;
  end: number;
}

/** The count operand of a `X === 1` / `1 === X` (or `!==`) test, with whether the
 *  test is negated, or null when the test isn't an equality against the literal 1. */
function pluralCountOperand(test: any): { expr: any; negated: boolean } | null {
  if (test?.type !== "BinaryExpression") return null;
  const op = test.operator;
  // Strict equality ONLY: `count == 1` with a non-number count would feed a bad
  // value into the ICU plural; narrow to `===`/`!==`.
  if (op !== "===" && op !== "!==") return null;
  const negated = op === "!==";
  const isOne = (n: any) => n?.type === "NumericLiteral" && n.value === 1;
  const isCount = (n: any) =>
    n?.type === "Identifier" ||
    (n?.type === "MemberExpression" && !n.computed && n.property?.type === "Identifier");
  if (isOne(test.right) && isCount(test.left)) return { expr: test.left, negated };
  if (isOne(test.left) && isCount(test.right)) return { expr: test.right, negated };
  return null;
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
  if (branch?.type === "StringLiteral") {
    // A branch is always followed by its closing `}` → after: true (a trailing
    // apostrophe, e.g. "users'", would otherwise open a quote) (R4 review).
    return { text: escapeIcuText(branch.value, { extra: "#", after: true }), hasCountInterp: false };
  }
  if (branch?.type === "TemplateLiteral") {
    const { quasis, expressions } = branch;
    let text = "";
    let hasCountInterp = false;
    for (let i = 0; i < quasis.length; i++) {
      text += escapeIcuText(quasis[i].value.cooked ?? quasis[i].value.raw, {
        extra: "#",
        after: true, // followed by the pound `#` or the branch's closing `}`
      });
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
  const operand = pluralCountOperand(node.test);
  if (!operand) return null;
  const countText = source.slice(operand.expr.start, operand.expr.end);

  // `=== 1` → consequent is the singular (one); `!== 1` flips it.
  const oneBranch = operand.negated ? node.alternate : node.consequent;
  const otherBranch = operand.negated ? node.consequent : node.alternate;
  const one = pluralBranchText(oneBranch, source, countText);
  const other = pluralBranchText(otherBranch, source, countText);
  if (!one || !other) return null;
  if (!one.hasCountInterp && !other.hasCountInterp) return null; // not a plural → fall back

  // `{$count, plural, …}` is MALFORMED_ARGUMENT — sanitize like other placeholders.
  const countName = operand.expr.type === "Identifier" ? icuArgName(operand.expr.name) : "count";
  // `=1` (exact-1), NOT the CLDR `one` keyword: `=== 1` means exactly 1 in every
  // locale, whereas `one` also matches 21/31/… in Russian etc., which would show
  // the singular branch for those counts after translation. `=1` is faithful and
  // takes precedence over keyword categories the translator layers on `other`.
  return {
    message: `{${countName}, plural, =1 {${one.text}} other {${other.text}}}`,
    countName,
    countStart: operand.expr.start,
    countEnd: operand.expr.end,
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
const LITERAL_ROLES = new Set<CandidateRole>(["jsx-text", "jsx-attr", "jsx-expr-string", "conditional"]);

export interface RecordOptions {
  /**
   * ICU-escape literal text (apostrophes that would swallow a placeholder,
   * literal { } <). next-intl ONLY — i18next text isn't ICU. Default on.
   */
  icu?: boolean;
  richText?: boolean;
  /**
   * Join a `count === 1 ? singular : plural` ternary into one ICU plural message
   * (`plural` role, applied via next-intl `t("key", { count })`). next-intl-ONLY,
   * for the same reasons as `richText`: inline ICU plurals don't survive the
   * i18next JSON serializer and plain react-i18next uses `_one/_other` key
   * suffixes. Off → the branches fall back to per-string `conditional`. Default on.
   */
  plural?: boolean;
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
    } = {},
  ): void {
    const trimmed = rawValue.trim();
    if (!isTranslatableString(trimmed)) return;

    const line = path.node.loc?.start.line ?? 0;
    const column = path.node.loc?.start.column ?? 0;
    const { sanitized: plain } = sanitizeForPrompt(trimmed, `${filePath}:${line}`);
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
      autoContext: deriveAutoContext(role, extra.attribute, elementName),
      insideComparison: detectInsideComparison(path),
      insideCall: enclosingCallName(path),
      sanitized,
      hash: hashString(sanitized),
      componentPath: enclosingComponentPath(path),
      context: resolveExplicitContext(line, column, contextComments),
      line,
      interpolations: extra.interpolations,
      richTags: extra.richTags,
    });
  }

  // Shared by the JSXElement and JSXFragment visitors: if this element/fragment's
  // direct children form a single joined message (compound interpolation), record
  // it as one candidate and claim its content region so the nested leaves below
  // are suppressed. A run inside an already-claimed region is skipped.
  function recordRunVisitor(path: any): void {
    if (isConsumed(path.node)) return;
    // Claim the region whenever a run FORMS (even if the message turns out not to
    // be translatable), matching the old guard: the leaves it spans belong to the
    // run and must not be recorded separately either way. Compound (no markup)
    // and rich (with markup) are mutually exclusive by the element-child test.
    const compound = jsxCompoundRun(path.node, source, icu);
    if (compound) {
      consumed.push(contentRegion(path.node));
      record(compound.start, compound.end, "jsx-compound", compound.message, path, {
        interpolations: compound.interpolations,
      });
      return;
    }
    if (!richText) return; // i18next has no t.rich → let the markup fall back to per-node
    const rich = jsxRichRun(path.node, source);
    if (rich) {
      consumed.push(contentRegion(path.node));
      record(rich.start, rich.end, "jsx-rich", rich.message, path, {
        interpolations: rich.interpolations,
        richTags: rich.richTags,
      });
    }
  }

  traverse(ast, {
    JSXElement(path: any) {
      recordRunVisitor(path);
    },

    JSXFragment(path: any) {
      recordRunVisitor(path);
    },

    ConditionalExpression(path: any) {
      if (!plural) return; // i18next: no inline ICU plurals → branches fall back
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
      // Owned by a joined run (the element/fragment visitor claimed this region);
      // it records the whole run as one message — don't also emit the fragment.
      if (isConsumed(path.node)) return;
      const { leading, trailing } = jsxTextEdges(path.node, source);
      record(
        path.node.start + leading,
        path.node.end - trailing,
        "jsx-text",
        raw,
        path,
      );
    },

    StringLiteral(path: any) {
      if (isConsumed(path.node)) return; // inside a joined run (e.g. a nested tag's attribute)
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

    TemplateLiteral(path: any) {
      if (isConsumed(path.node)) return; // inside a joined run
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
      consumed.push([path.node.start, path.node.end]);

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
      const { names, interpolations } = assignInterpNames(raws, source);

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
