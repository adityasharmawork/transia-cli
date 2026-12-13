import { describe, it, expect } from "vitest";
import { parse as babelParse } from "@babel/parser";
import { parse as icuParse } from "@formatjs/icu-messageformat-parser";
import { recordCandidates } from "../../src/parser/candidates";
import { isTranslatableString } from "../../src/parser/filters";
import { transformSource } from "../../src/commands/apply";

// R13b — A3-12 (words inside ${} of a template stayed English) and A3-13 (real
// copy skipped by heuristics; markup-wrapped counts not taken as plural evidence).

const wrap = (jsx: string) =>
  `export function C({ count, n, role, rank }: any) {\n  return (\n    <div>\n      ${jsx}\n    </div>\n  );\n}\n`;
const nextIntl = { richText: true, plural: true, icu: true };
const i18next = { richText: false, plural: false, icu: false };
const messages = (jsx: string, opts = nextIntl) => recordCandidates(wrap(jsx), "C.tsx", opts).map((c) => c.sanitized);
const applyAll = (jsx: string) => {
  const src = wrap(jsx);
  const hashes = new Set(recordCandidates(src, "C.tsx").map((c) => c.hash));
  return transformSource(src, "C.tsx", { knownHashes: hashes, format: "next-intl" }).output;
};

describe("A3-12 — a choice inside a template literal is part of the message", () => {
  it("`Found ${n} ${n === 1 ? 'result' : 'results'}` → one plural message", () => {
    const jsx = "<p>{`Found ${n} ${n === 1 ? \"result\" : \"results\"}`}</p>";
    const [m] = messages(jsx);
    expect(m).toBe("{n, plural, =1 {Found # result} other {Found # results}}");
    expect(() => icuParse(m)).not.toThrow();
    const out = applyAll(jsx);
    expect(out).toMatch(/t\("[a-z0-9_]+", \{ n(: n)? \}\)/);
    expect(out).not.toContain('"results"');
    expect(() => babelParse(out, { sourceType: "module", plugins: ["jsx", "typescript"] })).not.toThrow();
  });

  it("works in a copy attribute too", () => {
    expect(messages("<button title={`${count} ${count === 1 ? \"item\" : \"items\"} selected`}>x</button>")).toContain(
      "{count, plural, =1 {# item selected} other {# items selected}}",
    );
  });

  it("a select (role === 'admin') inside a template", () => {
    expect(messages("<p>{`You are ${role === \"admin\" ? \"an admin\" : \"a member\"} here`}</p>")).toEqual([
      "{role, select, admin {You are an admin here} other {You are a member here}}",
    ]);
  });

  it("no count evidence → not a plural (rank === 1 is an ordinal, not a count)", () => {
    for (const m of messages("<p>{`You finished ${rank === 1 ? \"first\" : \"as runner-up\"} today`}</p>")) {
      expect(m).not.toContain("plural");
    }
  });

  it("i18next is unchanged (no ICU choices there)", () => {
    for (const m of messages("<p>{`Found ${n} ${n === 1 ? \"result\" : \"results\"}`}</p>", i18next)) {
      expect(m).not.toContain("plural");
    }
  });
});

describe("A3-13 — copy the heuristics used to skip", () => {
  it("short all-caps badges and acronyms shown as copy are translated", () => {
    expect(messages("<span>NEW</span>")).toEqual(["NEW"]);
    expect(messages("<a>FAQ</a>")).toEqual(["FAQ"]);
  });

  it("constant-shaped tokens are still skipped", () => {
    expect(isTranslatableString("API_KEY")).toBe(false);
    expect(isTranslatableString("HTTP2")).toBe(false);
    expect(isTranslatableString("V2_FLAG")).toBe(false);
  });

  it("words that merely START like a CSS utility are copy", () => {
    expect(messages("<span>blocked</span>")).toEqual(["blocked"]);
    expect(messages("<span>hidden from search</span>")).toEqual(["hidden from search"]);
    expect(isTranslatableString("fixed price")).toBe(true);
    expect(isTranslatableString("Relative dates")).toBe(true);
  });

  it("real class lists are still skipped", () => {
    for (const cls of ["flex items-center gap-2", "hidden", "hover:bg-blue-500 p-4", "md:flex lg:grid-cols-3", "-mt-2 rounded-lg shadow"]) {
      expect(isTranslatableString(cls)).toBe(false);
    }
  });

  it("<strong>{count}</strong> beside the ternary is count evidence → one plural sentence", () => {
    expect(messages("<p><strong>{count}</strong> {count === 1 ? \"task\" : \"tasks\"} left</p>")).toEqual([
      "{count, plural, =1 {<strong>#</strong> task left} other {<strong>#</strong> tasks left}}",
    ]);
  });
});

describe("A3-13 review follow-ups", () => {
  it("technical all-caps tokens stay skipped: HTTP methods, currency codes, file types", () => {
    for (const t of ["GET", "POST", "PUT", "PATCH", "DELETE", "USD", "EUR", "JPY", "SKU", "PDF", "JSON", "CSV", "API", "URL"]) {
      expect(isTranslatableString(t), t).toBe(false);
    }
  });

  it("short codes with a digit are copy again (Q1, A4, V2), as before", () => {
    for (const t of ["Q1", "A4", "V2"]) expect(isTranslatableString(t), t).toBe(true);
  });

  it("class lists with modern Tailwind syntax are still class lists", () => {
    for (const cls of [
      "flex !p-4",
      "flex data-[state=open]:bg-accent",
      "inline-flex items-center has-[>svg]:px-3",
      "flex group items-center",
      "flex transform rotate-45",
      "peer hidden [mask-type:luminance]",
    ]) {
      expect(isTranslatableString(cls), cls).toBe(false);
    }
  });
});
