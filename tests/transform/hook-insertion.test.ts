import { describe, it, expect } from "vitest";
import { parse } from "@babel/parser";
import { transformSource } from "../../src/commands/apply";
import { recordCandidates } from "../../src/parser/candidates";
import { isLikelyUserFacing } from "../../src/parser/classify";

// R3 (audit BA-2/3/4/5/9): a hook may only go at the top level of a COMPONENT
// (or custom hook) — never in a callback, handler, helper or loop — and must
// never be shadowed, duplicated, or spliced into a string / JSX text.

const parsesOk = (s: string) => {
  try {
    parse(s, { sourceType: "module", plugins: ["jsx", "typescript"] });
    return true;
  } catch {
    return false;
  }
};

const run = (src: string, format: "next-intl" | "i18next" = "next-intl") => {
  const known = new Set(
    recordCandidates(src, "T.tsx", { richText: format === "next-intl", plural: format === "next-intl" })
      .filter((c) => isLikelyUserFacing(c, []))
      .map((c) => c.hash),
  );
  return transformSource(src, "T.tsx", { knownHashes: known, format });
};

const hookCount = (s: string) => (s.match(/useTranslations\(\)|useTranslation\(\)/g) ?? []).length;

describe("BA-3 the hook goes into the component, never a callback / handler / helper", () => {
  it("forwardRef: hook in the component arrow, not in the onClick handler", () => {
    const src = `import { forwardRef } from "react";
export const SaveButton = forwardRef((props: any, ref: any) => (
  <button ref={ref} onClick={() => alert("ok")}>Save changes</button>
));`;
    const { output } = run(src);
    expect(hookCount(output)).toBe(1);
    expect(output).toContain(`onClick={() => alert("ok")}`); // handler untouched
    expect(output).toMatch(/forwardRef\(\(props: any, ref: any\) => \{\s*const t = useTranslations\(\);/);
    expect(parsesOk(output)).toBe(true);
  });

  it("memo(function Card): hook in Card's body, not in the .map callback", () => {
    const src = `import { memo } from "react";
export const Card = memo(function Card({ items }: any) {
  return <ul>{items.map((i: any) => <li key={i}>Menu item</li>)}</ul>;
});`;
    const { output } = run(src);
    expect(hookCount(output)).toBe(1);
    expect(output).toMatch(/function Card\(\{ items \}: any\) \{\s*const t = useTranslations\(\);/);
    expect(output).toContain("(i: any) => <li key={i}>{t(");
  });

  it("a lowercase render helper inside a component closes over the component's t", () => {
    const src = `export function List({ items }: any) {
  const renderLabel = (i: any) => <span>Label text</span>;
  return <ul>{items.map(renderLabel)}</ul>;
}`;
    const { output } = run(src);
    expect(hookCount(output)).toBe(1);
    expect(output).toMatch(/export function List\(\{ items \}: any\) \{\s*const t = useTranslations\(\);/);
    expect(output).toContain(`const renderLabel = (i: any) => <span>{t(`);
  });

  it("skips (and reports) a module-level helper and module-level JSX — no hook outside a component", () => {
    const src = `function statusBadge() { return <span>Active badge</span>; }
const ROWS = ["a"].map((r) => <li key={r}>Module row</li>);
export function Page() { return <div>{statusBadge()}{ROWS}<p>Page body text</p></div>; }`;
    const { output, skippedComponents } = run(src);
    expect(output).toContain("<span>Active badge</span>");
    expect(output).toContain("<li key={r}>Module row</li>");
    expect(output).not.toContain("<p>Page body text</p>"); // the real component is still applied
    expect(hookCount(output)).toBe(1);
    expect(skippedComponents.length).toBeGreaterThan(0);
  });

  it("custom hooks (useX) may host the hook", () => {
    const src = `export function useLabels() { return { title: <b>Dashboard title</b> }; }`;
    const { output } = run(src);
    expect(output).toMatch(/export function useLabels\(\) \{\s*const t = useTranslations\(\);/);
  });
});

describe("BA-2 / BA-4 reuse only a real, unshadowed ROOT hook", () => {
  it("does not reuse a namespaced hook (flat keys would resolve as nav.key)", () => {
    const src = `import { useTranslations } from "next-intl";
export function Nav() {
  const tNav = useTranslations("nav");
  return <a>{tNav("home")} Sign out now</a>;
}`;
    const { output } = run(src);
    expect(output).toMatch(/const t = useTranslations\(\);/);
    expect(output).toContain(`useTranslations("nav")`);
  });

  it("reuses an existing root hook instead of declaring a second one", () => {
    const src = `import { useTranslations } from "next-intl";
export function A() {
  const t = useTranslations();
  return <p>Fresh new copy</p>;
}`;
    const { output } = run(src);
    expect(hookCount(output)).toBe(1);
    expect(output).toContain(`{t("fresh_new_copy_`);
  });

  it("a hook name that only appears in a comment is not a hook; a shadowing map((t)=>…) forces a fresh name", () => {
    const src = `// TODO migrate to useTranslations() later
export function Rows({ rows }: any) {
  return <div><h2>Popular tags</h2>{rows.map((t: any) => <i key={t}>{t}</i>)}</div>;
}`;
    const { output } = run(src);
    expect(output).toContain(`import { useTranslations } from "next-intl";`);
    expect(output).toMatch(/const tTransia = useTranslations\(\);/);
    expect(output).toContain(`{tTransia("popular_tags_`);
  });

  it("i18next: re-applying a component that already has const { t } = useTranslation() adds no duplicate", () => {
    const src = `import { useTranslation } from "react-i18next";
export function A() {
  const { t } = useTranslation();
  return <div><p>{t("old_key_abcdef")}</p><p>Brand new string</p></div>;
}`;
    const { output } = run(src, "i18next");
    expect(hookCount(output)).toBe(1);
    expect(parsesOk(output)).toBe(true);
    expect(output).toContain(`{t("brand_new_string_`);
  });

  it("a destructured ({ t }) param shadows t → fresh name", () => {
    const src = `export function L({ items }: any) {
  return <ul>{items.map(({ t }: any) => <li key={t}>Item label</li>)}</ul>;
}`;
    const { output } = run(src);
    expect(output).toMatch(/const tTransia = useTranslations\(\);/);
    expect(output).toContain(`{tTransia("item_label_`);
  });
});

describe("BA-5 the hook is inserted as a statement, never inside a string or JSX text", () => {
  it("a template literal with a newline before the JSX is left intact", () => {
    const src = "export function A() { const css = `a\nb`; return <p>Hello there</p>; }";
    const { output } = run(src);
    expect(output).toContain("const css = `a\nb`;");
    expect(output).toMatch(/export function A\(\) \{\s*const t = useTranslations\(\);/);
    expect(parsesOk(output)).toBe(true);
  });

  it("JSX that opens on the same line as the body brace gets the hook before it, not in its text", () => {
    const src = "export function A() { return <div>\n  Hello there\n</div>; }";
    const { output } = run(src);
    expect(output).not.toMatch(/<div>[^<]*const t = useTranslations/);
    expect(output).toMatch(/export function A\(\) \{\s*const t = useTranslations\(\);/);
  });
});

describe("BA-9 imports: aliases, pragmas, shebangs, line endings", () => {
  it("an aliased next-intl import is called by its alias (no unbound name, no duplicate import)", () => {
    const src = `import { useTranslations as useT } from "next-intl";
export function A() { const x = useT("nav"); return <p>Plain copy here</p>; }`;
    const { output } = run(src);
    expect(output).toMatch(/const t = useT\(\);/);
    expect((output.match(/from "next-intl"/g) ?? []).length).toBe(1);
    expect(parsesOk(output)).toBe(true);
  });

  it("inserts after a leading // @ts-nocheck pragma and after a shebang", () => {
    const nocheck = run(`// @ts-nocheck\nexport function A() { return <p>Some copy text</p>; }`).output;
    expect(nocheck.startsWith("// @ts-nocheck\n")).toBe(true);
    const shebang = run(`#!/usr/bin/env node\nexport function A() { return <p>Some copy text</p>; }`).output;
    expect(shebang.startsWith("#!/usr/bin/env node\n")).toBe(true);
    expect(parsesOk(shebang)).toBe(true);
  });

  it("uses CRLF for inserted lines in a CRLF file", () => {
    const src = "export function A() {\r\n  return <p>Some copy text</p>;\r\n}\r\n";
    const { output } = run(src);
    expect(output.replace(/\r\n/g, "")).not.toContain("\n");
  });
});

describe("R3 review — host rule generalized, TDZ-safe reuse, robust wrapping", () => {
  it("#1 hosts inside any HOC, compound members and casts get a hook", () => {
    for (const src of [
      `export const Panel = observer(() => <div>Panel title here</div>);`,
      `export default connect(mapState)((p: any) => <p>Connected text here</p>);`,
      `export default withRouter(() => <p>Routed text here</p>);`,
      `const Card: any = {}; Card.Header = () => <h2>Card header text</h2>;`,
      `export const Foo = ((p: any) => <div>Cast component text</div>) as React.FC;`,
      `export const page: React.FC = () => <div>Typed page text</div>;`,
    ]) {
      const { output, wrapped } = run(src);
      expect(wrapped, src).toBe(1);
      expect(output, src).toContain("useTranslations()");
      expect(parsesOk(output), src).toBe(true);
    }
  });

  it("#2 a named function expression passed to .map / useCallback is not a host", () => {
    const src = `export function List({ items }: any) {
  const Render = useCallback(function Render() { return <b>Bold label</b>; }, []);
  return <ul>{items.map(function Item(i: any) { return <li key={i}>Menu item</li>; })}{Render()}</ul>;
}`;
    const { output } = run(src);
    expect(hookCount(output)).toBe(1);
    expect(output).toMatch(/export function List\(\{ items \}: any\) \{\s*const t = useTranslations\(\);/);
  });

  it("#3 an existing hook declared AFTER a site is not reused (no TDZ); a fresh one goes first", () => {
    const src = `import { useTranslations } from "next-intl";
export function A() {
  const el = <input placeholder="Search products" />;
  const t = useTranslations();
  return <div>{el}</div>;
}`;
    const { output } = run(src);
    expect(output).toMatch(/export function A\(\) \{\s*const tTransia = useTranslations\(\);/);
    expect(output).toContain(`placeholder={tTransia("search_products_`);
  });

  it("#4 a parenthesized body with nested parens or a ')' in a comment still parses", () => {
    for (const src of [
      `export const H = () => ((<h1>Welcome home</h1>));`,
      `export const D = () => (\n  <div>Some body copy</div>\n  // keep (note)\n);`,
    ]) {
      const { output, wrapped } = run(src);
      expect(wrapped, src).toBe(1);
      expect(parsesOk(output), output).toBe(true);
    }
  });

  it("#5 a type-only import doesn't count as importing the hook", () => {
    const src = `import type { useTranslations } from "next-intl";
export function A() { return <p>Some copy text</p>; }`;
    const { output } = run(src);
    // The type-only import binds the name, so the VALUE import is aliased (a second
    // unaliased import would be a TS duplicate identifier) and the hook calls it.
    const m = output.match(/^import \{ useTranslations as (\w+) \} from "next-intl";$/m);
    expect(m).not.toBeNull();
    expect(output).toContain(`const t = ${m![1]}();`);
  });

  it("#6 a local useTranslations from another module is not clobbered (aliased import)", () => {
    const src = `import { useTranslations } from "@/i18n";
export function A() { const x = useTranslations("ns"); return <p>Some copy text</p>; }`;
    const { output } = run(src);
    expect(parsesOk(output)).toBe(true);
    expect(output).toContain(`import { useTranslations } from "@/i18n";`);
    expect(output).toMatch(/import \{ useTranslations as (\w+) \} from "next-intl";/);
  });

  it("#7 getTranslations({ locale }) without a namespace is reused", () => {
    const src = `import { getTranslations } from "next-intl/server";
export default async function Page({ params }: any) {
  const t = await getTranslations({ locale: params.locale });
  return <p>Page copy text</p>;
}`;
    const { output } = run(src);
    expect((output.match(/getTranslations\(/g) ?? []).length).toBe(1);
    expect(output).toContain(`{t("page_copy_text_`);
  });
});

describe("R3 re-review — factories are not hosts; recover main's shapes; safer reuse", () => {
  it("#1 store / context / atom factories and connect's mapState get no hook", () => {
    for (const src of [
      `import { create } from "zustand";\nexport const useModal = create((set: any) => ({ open: () => set({ content: <ConfirmDialog title="Delete this item?" /> }) }));`,
      `export const Ctx = createContext(() => <p>Context default text</p>);`,
      `export const MessageAtom = atom(() => <p>Atom default text</p>);`,
      `export default connect((state: any) => ({ label: <b>Mapped label text</b> }))(Comp);`,
      `export default withAuth(async (req: any) => <p>Handler body text</p>);`,
    ]) {
      expect(run(src).output, src).not.toContain("useTranslations()");
    }
  });

  it("#1 HOC components are still hosts", () => {
    for (const src of [
      `export const Panel = observer(() => <div>Panel title here</div>);`,
      `export default connect(mapState)(function Inner() { return <p>Connected text here</p>; });`,
      `export const Root = mobx.observer(() => <p>Observed text here</p>);`,
    ]) {
      expect(run(src).output, src).toContain("useTranslations()");
    }
  });

  it("#2 an un-awaited getTranslations() is not reused as the translator", () => {
    const src = `import { getTranslations } from "next-intl/server";
export default async function Page() { const tp = getTranslations(); return <p>Welcome back friend</p>; }`;
    const { output } = run(src);
    expect(output).toMatch(/const t = await getTranslations\(\);/);
    expect(output).not.toContain(`tp("welcome`);
  });

  it("#3 a string-literal or computed namespace key is not a root call", () => {
    for (const arg of [`{ "namespace": "x" }`, `{ [k]: v }`]) {
      const src = `import { getTranslations } from "next-intl/server";
export default async function Page() { const tp = await getTranslations(${arg}); return <p>Some page copy</p>; }`;
      expect(run(src).output, arg).toMatch(/const t = await getTranslations\(\);/);
    }
  });

  it("#4 a string in a parameter default is skipped, never given a body-scoped t", () => {
    const src = `export function Page({ label = <b>Default label text</b> }: any) { return <p>{label} Body copy here</p>; }`;
    const { output } = run(src);
    expect(output).toContain(`<b>Default label text</b>`);
    expect(output).not.toContain(`<p>{label} Body copy here</p>`);
    expect(parsesOk(output)).toBe(true);
  });

  it("#5 the hook alias avoids an existing binding of the same name", () => {
    const src = `import { useTranslations } from "@/i18n";
const useTranslationsNextIntl = 1;
export function A() { const x = useTranslations("ns"); return <p>Some copy text</p>; }`;
    expect(parsesOk(run(src).output)).toBe(true);
  });

  it("#6 shapes main translated: route component props, default-exported lowercase, CommonJS", () => {
    for (const src of [
      `export const Route = createFileRoute("/")({ component: () => <p>Route body text</p> });`,
      `const page = () => <p>Lowercase page text</p>;\nexport default page;`,
      `function page() { return <p>Declared page text</p>; }\nexport { page as default };`,
      `module.exports = () => <p>CommonJS page text</p>;`,
    ]) {
      const { output, wrapped } = run(src);
      expect(wrapped, src).toBe(1);
      expect(output, src).toContain("useTranslations()");
    }
  });
});
