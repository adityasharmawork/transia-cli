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
