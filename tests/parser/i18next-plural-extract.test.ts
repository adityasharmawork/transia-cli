import { describe, it, expect } from "vitest";
import { parse as babelParse } from "@babel/parser";
import { recordCandidates } from "../../src/parser/candidates";
import { transformSource } from "../../src/commands/apply";

// R14 — i18next gets plural messages too (they used to stay a ternary of two
// separately translated fragments, wrong for languages with 3+ plural forms).
// The plural argument is always `count` (i18next pluralizes on that option).

const wrap = (jsx: string) =>
  `export function C({ count, n, role, rank }: any) {\n  return (\n    <div>\n      ${jsx}\n    </div>\n  );\n}\n`;
const i18next = { richText: false, plural: true, icu: false };
const messages = (jsx: string) => recordCandidates(wrap(jsx), "C.tsx", i18next).map((c) => c.sanitized);
const applyI18n = (jsx: string) => {
  const src = wrap(jsx);
  const hashes = new Set(recordCandidates(src, "C.tsx", i18next).map((c) => c.hash));
  return transformSource(src, "C.tsx", { knownHashes: hashes, format: "i18next" }).output;
};

describe("i18next plural extraction", () => {
  it("{count} {count === 1 ? 'task' : 'tasks'} left → one plural sentence", () => {
    expect(messages(`<p>{count} {count === 1 ? "task" : "tasks"} left</p>`)).toEqual([
      "{count, plural, =1 {# task left} other {# tasks left}}",
    ]);
  });

  it("the plural argument is always `count`, whatever the variable is called", () => {
    const jsx = `<p>{n} {n === 1 ? "file" : "files"}</p>`;
    expect(messages(jsx)).toEqual(["{count, plural, =1 {# file} other {# files}}"]);
    const out = applyI18n(jsx);
    expect(out).toMatch(/t\("[a-z0-9_]+", \{ count: n \}\)/);
    expect(() => babelParse(out, { sourceType: "module", plugins: ["jsx", "typescript"] })).not.toThrow();
  });

  it("a standalone ternary with the count in a branch", () => {
    expect(messages("<p>{n === 1 ? \"One file\" : `${n} files`}</p>")).toEqual([
      "{count, plural, =1 {One file} other {# files}}",
    ]);
  });

  it("=0 / =1 arms are written in canonical order (so the catalog folds back to the same message)", () => {
    expect(messages("<p>{n === 1 ? \"One file\" : n === 0 ? \"No files\" : `${n} files`}</p>")).toEqual([
      "{count, plural, =0 {No files} =1 {One file} other {# files}}",
    ]);
  });

  it("a template literal plural", () => {
    expect(messages("<p>{`Found ${n} ${n === 1 ? \"result\" : \"results\"}`}</p>")).toEqual([
      "{count, plural, =1 {Found # result} other {Found # results}}",
    ]);
  });

  it("what i18next can't express falls back to separate strings: =2, select, a literal #", () => {
    for (const jsx of [
      "<p>{n === 2 ? \"Two files\" : `${n} files`}</p>",
      `<p>You are {role === "admin" ? "an admin" : "a member"}</p>`,
      `<p>{count} {count === 1 ? "issue" : "issues"} in #general</p>`,
    ]) {
      for (const m of messages(jsx)) expect(m).not.toMatch(/plural|select/);
    }
  });

  it("i18next text is never ICU-escaped (an apostrophe stays one apostrophe)", () => {
    expect(messages(`<p>{count} {count === 1 ? "user's file" : "users' files"}</p>`)).toEqual([
      "{count, plural, =1 {# user's file} other {# users' files}}",
    ]);
  });
});
