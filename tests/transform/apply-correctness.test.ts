import { describe, it, expect } from "vitest";
import { parse as babelParse } from "@babel/parser";
import { recordCandidates } from "../../src/parser/candidates";
import { transformSource } from "../../src/commands/apply";

// R10 (audit cycle 3, A3-*): apply must never change what English renders, break
// the build, or wire hooks unsafely.

const apply = (src: string, file = "C.tsx") => {
  const hashes = new Set(recordCandidates(src, file).map((c) => c.hash));
  return transformSource(src, file, { knownHashes: hashes, format: "next-intl" });
};
const parses = (out: string) => babelParse(out, { sourceType: "module", plugins: ["jsx", "typescript"] });
const msgs = (src: string) => recordCandidates(src, "C.tsx").map((c) => c.sanitized);

describe("A3-1 — spaces inside string literals are never dropped", () => {
  it("a '+' chain becomes ONE message with placeholders", () => {
    const src = `export function C({ n, total, name }: any) {\n  return <div><p>{"Page " + n + " of " + total}</p><button title={"Delete " + name}>x</button></div>;\n}\n`;
    expect(msgs(src)).toEqual(expect.arrayContaining(["Page {n} of {total}", "Delete {name}"]));
    const { output } = apply(src);
    expect(output).toMatch(/\{t\("page_n_of_total_[0-9a-f]+", \{ n: n, total: total \}\)\}/);
    expect(output).toMatch(/title=\{t\("delete_name_[0-9a-f]+", \{ name: name \}\)\}/);
  });

  it("numeric addition at the head of a chain is not flattened", () => {
    const src = `export function C({ a, b }: any) {\n  return <p>{a + b + " items"}</p>;\n}\n`;
    expect(msgs(src).some((m) => m.includes("{a}") && m.includes("{b}"))).toBe(false);
  });

  it("a literal with edge spaces keeps them OUTSIDE t() (still translated, same render)", () => {
    const src = `export function C({ isNew }: any) {\n  return <div><span>{isNew ? "New " : ""}Item</span><input placeholder="Search docs " /></div>;\n}\n`;
    const { output } = apply(src);
    expect(output).toMatch(/isNew \? `\$\{t\("new_[0-9a-f]+"\)\} ` : ""/);
    expect(output).toMatch(/placeholder=\{`\$\{t\("search_docs_[0-9a-f]+"\)\} `\}/);
    expect(() => parses(output)).not.toThrow();
  });
});

describe("A3-2 — React nodes are never passed as t() values", () => {
  it("{children} / {icon} fall back instead of t(…, { children })", () => {
    const src = `import type { ReactNode } from "react";\nexport function Note({ children, icon }: { children: ReactNode; icon: ReactNode }) {\n  return <div><p>Note: {children}</p><button>{icon} Save changes</button></div>;\n}\n`;
    const { output } = apply(src);
    expect(output).not.toMatch(/children: children/);
    expect(output).not.toMatch(/icon: icon/);
  });
});

describe("A3-3 — code and markup are never translated", () => {
  it("style / script / pre / code / kbd contents are left as-is", () => {
    const src = "export function C() {\n  return (<div>\n    <style jsx>{`.card { color: red; }`}</style>\n    <script>{`window.dataLayer = [];`}</script>\n    <pre>{`npm install transia`}</pre>\n    <code>npm run dev</code>\n    <kbd>Ctrl K</kbd>\n    <p>Real copy here</p>\n  </div>);\n}\n";
    expect(msgs(src)).toEqual(["Real copy here"]);
  });
});

describe("A3-4 — reusing an existing hook never hits its TDZ via a hoisted helper", () => {
  it("a site inside a nested function declaration gets a fresh hook at the top", () => {
    const src = `import { useTranslations } from "next-intl";\nexport function Feed() {\n  const header = renderHeader();\n  const t = useTranslations();\n  return <section>{header}<p>{t("x")}</p></section>;\n  function renderHeader() {\n    return <h2>Recent activity</h2>;\n  }\n}\n`;
    const { output } = apply(src);
    const firstStmt = output.indexOf("{", output.indexOf("export function Feed")) + 1;
    const body = output.slice(firstStmt);
    expect(body.trimStart().startsWith("const tTransia = useTranslations()")).toBe(true);
    expect(output).toMatch(/<h2>\{tTransia\("recent_activity_[0-9a-f]+"\)\}<\/h2>/);
  });
});

describe("A3-5 — hyphenated rich tag names", () => {
  it("are quoted keys, and the file is still applied", () => {
    const src = `export function C() {\n  return <p>Click the <my-button>Save</my-button> button to continue.</p>;\n}\n`;
    const { output, wrapped } = apply(src);
    expect(wrapped).toBe(1);
    expect(output).toContain(`"my-button": (chunks) =>`);
    expect(() => parses(output)).not.toThrow();
  });
});

describe("A3-8 — a nested PascalCase function called as a plain function isn't a component", () => {
  it("no hook inside Empty (it would be called conditionally)", () => {
    const src = `export function Page({ items }: any) {\n  function Empty() {\n    return <p>No items yet</p>;\n  }\n  if (!items.length) return Empty();\n  return <ul>{items.map((i: any) => <li key={i}>{i}</li>)}</ul>;\n}\n`;
    const { output } = apply(src);
    const empty = output.slice(output.indexOf("function Empty"), output.indexOf("if (!items"));
    expect(empty).not.toMatch(/useTranslations\(\)/);
    expect(output.indexOf("useTranslations()")).toBeLessThan(output.indexOf("function Empty"));
  });
});

describe("A3-9 — a JSDoc-style @jsxImportSource pragma stays first", () => {
  it("the import goes after the pragma", () => {
    const src = `/** @jsxImportSource @emotion/react */\nexport function C() {\n  return <p>Hello world</p>;\n}\n`;
    const { output } = apply(src);
    expect(output.indexOf("@jsxImportSource")).toBeLessThan(output.indexOf("import { useTranslations }"));
  });
});

describe("A3-11 — no unused hook for a component whose only sites are parameter defaults", () => {
  it("A gets no hook; B does", () => {
    const src = `export function A({ icon = <span title="Close dialog" /> }: any) {\n  return <div>{icon}</div>;\n}\nexport function B() {\n  return <p>Hello world</p>;\n}\n`;
    const { output } = apply(src);
    const a = output.slice(output.indexOf("export function A"), output.indexOf("export function B"));
    expect(a).not.toMatch(/useTranslations\(\)/);
    expect(output.slice(output.indexOf("export function B"))).toMatch(/useTranslations\(\)/);
  });
});

describe("R10 review", () => {
  it("#1 a '+' chain / template with edge spaces keeps them (Cart (3 items))", () => {
    const src = "export function C({ count }: any) {\n  return <div><span>Cart{\" (\" + count + \" items)\"}</span><span>Bag{` (${count} items)`}</span></div>;\n}\n";
    const { output } = apply(src);
    expect(output).toMatch(/\{` \$\{t\("count_items_[0-9a-f]+", \{ count: count \}\)\}`\}/);
    expect(() => parses(output)).not.toThrow();
  });

  it("#2 a nested component passed as a callback (items.map(Row)) isn't a host", () => {
    const src = `export default function List({ items }: any) {\n  function Row(item: any) {\n    return <li key={item}>Open item</li>;\n  }\n  return <ul>{items.map(Row)}</ul>;\n}\n`;
    const { output } = apply(src);
    const row = output.slice(output.indexOf("function Row"), output.indexOf("return <ul>"));
    expect(row).not.toMatch(/useTranslations\(\)/);
    expect(output.indexOf("useTranslations()")).toBeLessThan(output.indexOf("function Row"));
  });

  it("…but a nested component used only as JSX is still a host", () => {
    const src = `export default function List({ items }: any) {\n  function Row() {\n    return <li>Open item</li>;\n  }\n  return <ul><Row /></ul>;\n}\n`;
    const { output } = apply(src);
    const row = output.slice(output.indexOf("function Row"), output.indexOf("return <ul>"));
    expect(row).toMatch(/useTranslations\(\)/);
  });

  it("M2: chain operands that may be nodes or hide English aren't lifted; numbers fold into text", () => {
    expect(msgs(`export function C({ children, ok }: any) { return <div><p>{"Note: " + children}</p><p>{"Status: " + (ok ? "Active" : "Inactive")}</p></div>; }`)).not.toEqual(
      expect.arrayContaining([expect.stringMatching(/\{children\}|\{value/)]),
    );
    expect(msgs(`export function C() { return <p>{"Version " + 2 + "." + 0 + " is out"}</p>; }`)).toEqual(["Version 2.0 is out"]);
  });

  it("M3: startContent / endContent are React nodes", () => {
    const { output } = apply(`export function C({ startContent }: any) { return <button>{startContent} Save changes</button>; }`);
    expect(output).not.toMatch(/startContent: startContent/);
  });

  it("M4: a dropped parameter-default site doesn't block reusing the existing hook", () => {
    const src = `import { useTranslations } from "next-intl";\nexport function A({ icon = <span>Default icon</span> }: any) {\n  const t = useTranslations();\n  return <p>{icon} Welcome back friend</p>;\n}\n`;
    const { output } = apply(src);
    expect((output.match(/useTranslations\(\)/g) ?? []).length).toBe(1);
  });

  it("M5: a tag name ICU rejects falls back (no invalid message)", () => {
    expect(msgs(`export function C() { return <p>Click the <My$Link>docs</My$Link> page now</p>; }`).some((m) => m.includes("<My$Link>"))).toBe(false);
  });

  it("M6: i18next templates with literal braces aren't extracted (they'd become placeholders)", () => {
    const out = recordCandidates("export function C({ n }: any) { return <p title={`Use {curly} ${n} now`}>x</p>; }", "C.tsx", { richText: false, plural: false, icu: false }).map((c) => c.sanitized);
    expect(out.some((m) => m.includes("{curly}"))).toBe(false);
  });
});
