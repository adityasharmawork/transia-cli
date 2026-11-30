import { describe, it, expect } from "vitest";
import { parse, TYPE } from "@formatjs/icu-messageformat-parser";
import { escapeIcuText } from "../../src/parser/icu";
import { extractStringsFromSource } from "../../src/parser/extractor";

// R4 (audit BP-5, BP-6): every message Transia writes for next-intl must parse
// with the SAME parser next-intl uses at runtime, and render exactly the source
// text — apostrophes must not swallow placeholders/tags, literal { } < must not
// break the message.

/** Render a parsed message back to a skeleton: literals verbatim, args as {name}, tags as <t>…</t>. */
function skeleton(els: any[]): string {
  return els
    .map((e) => {
      if (e.type === TYPE.literal) return e.value;
      if (e.type === TYPE.argument) return `{${e.value}}`;
      if (e.type === TYPE.tag) return `<${e.value}>${skeleton(e.children)}</${e.value}>`;
      if (e.type === TYPE.plural) return `{${e.value}, plural}`;
      if (e.type === TYPE.pound) return "#";
      return "?";
    })
    .join("");
}
const renders = (msg: string) => skeleton(parse(msg));

describe("escapeIcuText — round-trips through the real ICU parser", () => {
  const tricky = [
    "We'll never share it",
    "Use {} braces",
    "Wrap your app in <Provider> first",
    "a'{b",
    "{'x",
    "x''y",
    "It's {literally} <3",
    "'quoted'",
    "{",
    "''",
  ];
  for (const s of tricky) {
    it(`renders ${JSON.stringify(s)} verbatim`, () => {
      expect(renders(escapeIcuText(s))).toBe(s);
    });
  }

  it("leaves ordinary apostrophes untouched (keeps existing keys stable)", () => {
    expect(escapeIcuText("We'll never share it. Don't worry.")).toBe("We'll never share it. Don't worry.");
  });

  it("treats a neighbouring placeholder/tag as a quote-able boundary", () => {
    // "Delete '" + {name} + "'?" — the apostrophes touch the placeholder braces.
    const msg = escapeIcuText("Delete '", { after: true }) + "{name}" + escapeIcuText("'?", { before: true });
    expect(renders(msg)).toBe("Delete '{name}'?");
  });
});

describe("extracted next-intl messages parse and render the source text", () => {
  const ext = (jsx: string) =>
    extractStringsFromSource(`export function C({ name, total }: any) { return (<div>${jsx}</div>); }`, "C.tsx", [], {
      richText: true,
      plural: true,
    }).strings.map((s) => s.original);

  it("BP-5 compound: an apostrophe around a placeholder stays literal", () => {
    const [msg] = ext(`<p>Are you sure you want to delete '{name}'?</p>`);
    expect(renders(msg)).toBe("Are you sure you want to delete '{name}'?");
  });

  it("BP-5 rich: an apostrophe around a tag stays literal", () => {
    const [msg] = ext(`<p>Click '<b>Save</b>' to continue</p>`);
    expect(renders(msg)).toBe("Click '<b>Save</b>' to continue");
  });

  it("BP-5 template: an apostrophe around an interpolation stays literal", () => {
    const [msg] = ext("<input placeholder={`Search in '${name}'`} />");
    expect(renders(msg)).toBe("Search in '{name}'");
  });

  it("BP-6 entity-decoded < and literal braces in plain text parse", () => {
    const out = ext(`<p>Wrap your app in &lt;Provider&gt; first</p><p>{"Use {curly} braces"}</p>`);
    expect(out.map(renders)).toEqual(["Wrap your app in <Provider> first", "Use {curly} braces"]);
  });

  it("BP-6 a $-prefixed identifier gets a valid argument name", () => {
    const src = `export function C({ $total }: any) { return (<div><p>Total due: {$total} today</p></div>); }`;
    const [msg] = extractStringsFromSource(src, "C.tsx", [], { richText: true, plural: true }).strings.map((s) => s.original);
    expect(() => parse(msg)).not.toThrow();
    expect(renders(msg)).toMatch(/^Total due: \{\w+\} today$/);
  });

  it("plural: adjacent specials in a branch render verbatim (was '{''}')", () => {
    const [msg] = ext("<p>{total === 1 ? \"1 {} item\" : `${total} {} items`}</p>");
    expect(() => parse(msg)).not.toThrow();
  });

  it("i18next (icu off) keeps plain text unescaped", () => {
    const out = extractStringsFromSource(`export function C() { return <p>{"Use {curly} braces"}</p>; }`, "C.tsx", [], {
      richText: false,
      plural: false,
      icu: false,
    }).strings.map((s) => s.original);
    expect(out).toEqual(["Use {curly} braces"]);
  });
});
