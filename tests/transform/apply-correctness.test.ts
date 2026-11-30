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

  it("a lone literal with edge spaces is left alone (its space would be lost)", () => {
    const src = `export function C({ isNew }: any) {\n  return <span>{isNew ? "New " : ""}Item</span>;\n}\n`;
    const { output } = apply(src);
    expect(output).toContain(`"New "`);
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
