import { describe, it, expect } from "vitest";
import { recordCandidates } from "../../src/parser/candidates";
import { transformSource } from "../../src/commands/apply";

// R12 (audit cycle 3, A3-7 / A3-10): i18next catalogs use {{x}} interpolation and
// Transia writes every {x} placeholder as {{x}} — so a LITERAL brace in copy would
// become an interpolation and its text would never render. And <Trans> children
// are react-i18next's own markup mapping (<1>…</1> by child index): rewriting them
// shifts the indexes.

const i18next = { richText: false, plural: false, icu: false };
const msgs = (src: string, opts = i18next) => recordCandidates(src, "C.tsx", opts).map((c) => c.sanitized);

describe("A3-7 — i18next: literal braces are never extracted (they'd become {{interpolations}})", () => {
  it("attributes, expression strings, ternary branches and JSX text with brace entities", () => {
    const src = `export function C({ ok }: any) {
  return (<div>
    <input placeholder="Use {name} to insert the name" />
    <p>{"Use {curly} braces here"}</p>
    <p>{ok ? "Value {set}" : "Value missing"}</p>
    <p>Literal &#123;braces&#125; in text</p>
    <p>Plain copy stays</p>
  </div>);
}`;
    expect(msgs(src).sort()).toEqual(["Plain copy stays", "Value missing"]);
  });

  it("next-intl (ICU-escaped) still extracts them", () => {
    const src = `export function C() { return <input placeholder="Use {name} to insert the name" />; }`;
    expect(msgs(src, { richText: true, plural: true, icu: true })).toEqual(["Use '{'name'}' to insert the name"]);
  });
});

describe("A3-10 — nothing inside react-i18next's <Trans> is rewritten", () => {
  const src = `import { Trans } from "react-i18next";
export function C() {
  return (<div>
    <Trans i18nKey="welcome" defaults="Hello <1>world</1>">Hello <b>world</b>, welcome back</Trans>
    <p>Outside copy here</p>
  </div>);
}`;
  it("no candidates inside <Trans> (children or attributes)", () => {
    expect(msgs(src)).toEqual(["Outside copy here"]);
  });
  it("apply leaves the <Trans> element byte-for-byte", () => {
    const hashes = new Set(recordCandidates(src, "C.tsx", i18next).map((c) => c.hash));
    const out = transformSource(src, "C.tsx", { knownHashes: hashes, format: "i18next" }).output;
    expect(out).toContain(`<Trans i18nKey="welcome" defaults="Hello <1>world</1>">Hello <b>world</b>, welcome back</Trans>`);
  });
});

describe("R12 review", () => {
  it("#1 an aliased / namespaced / TransWithoutContext <Trans> is never rewritten either", () => {
    const src = `import { Trans as T, TransWithoutContext } from "react-i18next";
import * as R from "react-i18next";
export function C() {
  return (<div>
    <T i18nKey="a">Hello <b>world</b>, welcome back</T>
    <R.Trans i18nKey="b">Read the <i>docs</i> today</R.Trans>
    <TransWithoutContext i18nKey="c">Plain inner copy</TransWithoutContext>
    <p>Outside copy here</p>
  </div>);
}`;
    expect(msgs(src)).toEqual(["Outside copy here"]);
  });

  it("#2 a project's OWN component named Trans (not from an i18n library) is still copy", () => {
    const src = `function Trans({ children }: any) { return <span>{children}</span>; }
export function C() { return <Trans>Welcome to the dashboard</Trans>; }`;
    expect(msgs(src, { richText: true, plural: true, icu: true })).toEqual(["Welcome to the dashboard"]);
  });

  it("#2 an i18n <Trans> inline in a next-intl sentence isn't absorbed into t.rich", () => {
    const src = `import { Trans } from "react-i18next";
export function C() { return <p>Read the <Trans i18nKey="x">guide</Trans> first please</p>; }`;
    const out = msgs(src, { richText: true, plural: true, icu: true });
    expect(out.some((m) => m.includes("<Trans>"))).toBe(false);
  });

  it("#3 a plural inside <pre> / <Trans> isn't rewritten", () => {
    const src = "import { Trans } from 'react-i18next';\nexport function C({ n }: any) { return <div><pre>{n === 1 ? `${n} file` : `${n} files`}</pre></div>; }";
    expect(msgs(src, { richText: true, plural: true, icu: true })).toEqual([]);
  });

  it("#4 i18next: a value named lng / ns / context isn't passed as an i18next OPTION", () => {
    const src = `export function C({ ns, lng, context }: any) { return <p>Namespace {ns} in {lng} for {context} now</p>; }`;
    const [m] = msgs(src);
    expect(m).not.toMatch(/\{(ns|lng|context)\}/);
    const hashes = new Set(recordCandidates(src, "C.tsx", i18next).map((c) => c.hash));
    const out = transformSource(src, "C.tsx", { knownHashes: hashes, format: "i18next" }).output;
    expect(out).not.toMatch(/\b(ns|lng|context): /);
  });

  it("#4 next-intl keeps those names (no key churn)", () => {
    const src = `export function C({ context }: any) { return <p>Shown for {context} only</p>; }`;
    expect(msgs(src, { richText: true, plural: true, icu: true })).toEqual(["Shown for {context} only"]);
  });
});
