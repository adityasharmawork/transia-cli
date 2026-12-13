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
    const msg = escapeIcuText("Delete '", { after: true }) + "{name}" + escapeIcuText("'?");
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

  it("i18next (icu off) keeps plain text unescaped — and skips literal braces (R12: {x} → {{x}})", () => {
    const opts = { richText: false, plural: false, icu: false };
    const out = extractStringsFromSource(`export function C() { return <p>{"Don't worry, it's fine"}</p>; }`, "C.tsx", [], opts).strings.map((s) => s.original);
    expect(out).toEqual(["Don't worry, it's fine"]);
    const braces = extractStringsFromSource(`export function C() { return <p>{"Use {curly} braces"}</p>; }`, "C.tsx", [], opts).strings;
    expect(braces).toEqual([]);
  });
});

describe("R4 review — fuzzed against the real parser in every context", () => {
  // Deterministic PRNG so failures reproduce.
  let seed = 1234567;
  const rnd = () => ((seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648);
  const ALPHA = "a '{}<>#| ";
  const gen = () => Array.from({ length: Math.floor(rnd() * 9) }, () => ALPHA[Math.floor(rnd() * ALPHA.length)]).join("");
  const literalOf = (els: any[]): string =>
    els.map((e) => (e.type === TYPE.literal ? e.value : e.type === TYPE.pound ? "#" : `[${e.type}]`)).join("");

  it("top level, next to a placeholder, inside a tag, and in a plural branch", () => {
    for (let n = 0; n < 4000; n++) {
      const a = gen();
      const b = gen();
      expect(renders(escapeIcuText(a)), JSON.stringify(a)).toBe(a);
      expect(renders(escapeIcuText(a, { after: true }) + "{x}" + escapeIcuText(b)), JSON.stringify([a, b])).toBe(`${a}{x}${b}`);
      expect(renders(`<b>${escapeIcuText(a, { after: true })}</b>`), JSON.stringify(a)).toBe(`<b>${a}</b>`);
      const plural = parse(`{n, plural, other {${escapeIcuText(a, { extra: "#", after: true })}}}`) as any;
      expect(literalOf(plural[0].options.other.value), JSON.stringify(a)).toBe(a);
    }
  });
});

describe("R4 review — extraction regressions", () => {
  const ext = (jsx: string, props = "n, name, $count") =>
    extractStringsFromSource(`export function C({ ${props} }: any) { return (<div>${jsx}</div>); }`, "C.tsx", [], {
      richText: true,
      plural: true,
    }).strings.map((s) => s.original);

  it("#1 a plural branch ending in an apostrophe parses", () => {
    for (const jsx of [
      "<p>{n === 1 ? \"1 file in 'Downloads'\" : `${n} files`}</p>",
      "<p>{n === 1 ? \"Only one user's\" : `All ${n} users'`}</p>",
    ]) {
      const [msg] = ext(jsx);
      expect(() => parse(msg), msg).not.toThrow();
    }
  });

  it("#4 an apostrophe before > stays literal", () => {
    expect(ext(`<input placeholder="Type '>' to filter" />`).map(renders)).toEqual(["Type '>' to filter"]);
  });

  it("#6 {name}'s keeps its plain form (no hash churn)", () => {
    expect(ext(`<p>See {name}'s settings now</p>`)).toEqual(["See {name}'s settings now"]);
  });

  it("#7 a $-prefixed plural count gets a valid argument name", () => {
    const [msg] = ext("<p>{$count === 1 ? \"1 item\" : `${$count} items`}</p>");
    expect(() => parse(msg), msg).not.toThrow();
  });
});
