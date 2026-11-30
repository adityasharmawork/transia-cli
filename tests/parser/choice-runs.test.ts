import { describe, it, expect } from "vitest";
import { parse as babelParse } from "@babel/parser";
import { parse as icuParse } from "@formatjs/icu-messageformat-parser";
import { recordCandidates } from "../../src/parser/candidates";
import { transformSource } from "../../src/commands/apply";
import { validateTranslation } from "../../src/output/validator";

// R7 / audit E2-5 + E2-10: a plural or gender/status choice INSIDE a sentence is
// one ICU message with the whole sentence in every branch (translators can
// reorder), not "file" / "files" / "uploaded" fragments.

const wrap = (jsx: string) =>
  `export function C({ count, n, gender, user, project }: any) {\n  return (\n    <div>\n      ${jsx}\n    </div>\n  );\n}\n`;
const nextIntl = { richText: true, plural: true, icu: true };
const messages = (jsx: string, opts = nextIntl) => recordCandidates(wrap(jsx), "C.tsx", opts).map((c) => c.sanitized);
const applyAll = (jsx: string) => {
  const src = wrap(jsx);
  const hashes = new Set(recordCandidates(src, "C.tsx").map((c) => c.hash));
  return transformSource(src, "C.tsx", { knownHashes: hashes, format: "next-intl" }).output;
};

describe("E2-5 — plural with the count outside the ternary", () => {
  it("{count} {count === 1 ? 'file' : 'files'} uploaded → one plural sentence", () => {
    const jsx = `<p>{count} {count === 1 ? "file" : "files"} uploaded</p>`;
    expect(messages(jsx)).toEqual(["{count, plural, =1 {# file uploaded} other {# files uploaded}}"]);
    const out = applyAll(jsx);
    expect(out).toContain(`t("`);
    expect(out).toContain(`count: count`);
    expect(() => babelParse(out, { sourceType: "module", plugins: ["jsx", "typescript"] })).not.toThrow();
  });

  it("a plural inside a sentence whose branch interpolates the count", () => {
    expect(messages("<p>Deployed {n === 1 ? \"1 service\" : `${n} services`} to production.</p>")).toEqual([
      "{n, plural, =1 {Deployed 1 service to production.} other {Deployed # services to production.}}",
    ]);
  });

  it("other values in the sentence stay placeholders inside every branch", () => {
    expect(messages(`<p>{user.name} uploaded {count} {count === 1 ? "file" : "files"}</p>`)).toEqual([
      "{count, plural, =1 {{name} uploaded # file} other {{name} uploaded # files}}",
    ]);
  });

  it("!== 1 flips the branches", () => {
    expect(messages(`<p>{count} {count !== 1 ? "files" : "file"} left</p>`)).toEqual([
      "{count, plural, =1 {# file left} other {# files left}}",
    ]);
  });

  it("a nested =0 / =1 / other chain is one plural (standalone and in a sentence)", () => {
    expect(messages("<p>{n === 0 ? \"No files\" : n === 1 ? \"1 file\" : `${n} files`}</p>")).toEqual([
      "{n, plural, =0 {No files} =1 {1 file} other {# files}}",
    ]);
    expect(messages("<p>You have {n === 0 ? \"no files\" : n === 1 ? \"one file\" : `${n} files`} here.</p>")).toEqual([
      "{n, plural, =0 {You have no files here.} =1 {You have one file here.} other {You have # files here.}}",
    ]);
  });

  it("a literal # in the sentence stays literal", () => {
    const [m] = messages(`<p>{count} {count === 1 ? "issue" : "issues"} in #general</p>`);
    expect(() => icuParse(m)).not.toThrow();
    expect(m).toContain("'#'general");
  });

  it("without evidence it's a count (no {n} anywhere), it is not treated as a plural", () => {
    const out = messages(`<p>You placed {rank === 1 ? "first" : "runner-up"} overall</p>`.replace("rank", "n"));
    expect(out.some((m) => m.includes("plural"))).toBe(false);
  });

  it("a translation of the produced message passes the validator", () => {
    const [m] = messages(`<p>{count} {count === 1 ? "file" : "files"} uploaded</p>`);
    expect(validateTranslation("k", m, "{count, plural, =1 {# Datei hochgeladen} other {# Dateien hochgeladen}}", "de").valid).toBe(true);
  });
});

describe("E2-10 — select inside a sentence", () => {
  it("gender chain → ICU select with the sentence in every branch", () => {
    const jsx = `<p>{gender === "female" ? "She" : gender === "male" ? "He" : "They"} will be notified.</p>`;
    expect(messages(jsx)).toEqual([
      "{gender, select, female {She will be notified.} male {He will be notified.} other {They will be notified.}}",
    ]);
    expect(applyAll(jsx)).toContain(`gender: gender`);
  });

  it("a key that isn't a plain word (spaces, 'other') falls back", () => {
    for (const jsx of [
      `<p>{gender === "not set" ? "Someone" : "They"} will be notified.</p>`,
      `<p>{gender === "other" ? "Someone" : "They"} will be notified.</p>`,
    ]) {
      expect(messages(jsx).some((m) => m.includes("select")), jsx).toBe(false);
    }
  });

  it("i18next (no ICU) never builds plural/select runs", () => {
    const out = messages(`<p>{count} {count === 1 ? "file" : "files"} uploaded</p>`, { richText: false, plural: false, icu: false });
    expect(out.some((m) => m.includes("plural"))).toBe(false);
  });
});

describe("choice runs — escaping fuzzed against the runtime parser", () => {
  let seed = 424242;
  const rnd = () => ((seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648);
  const ALPHA = "ab '{}<>#|";
  const gen = () => Array.from({ length: 1 + Math.floor(rnd() * 6) }, () => ALPHA[Math.floor(rnd() * ALPHA.length)]).join("");
  const jsxEsc = (t: string) => t.replace(/[{}<>]/g, (c) => `{"${c}"}`);

  it("plural and select sentences always parse", () => {
    let built = 0;
    for (let i = 0; i < 400; i++) {
      const [pre, post, one, other] = [gen(), gen(), gen(), gen()].map((x) => `word ${x}`);
      for (const jsx of [
        `<p>${jsxEsc(pre)} {count} {count === 1 ? ${JSON.stringify(one)} : ${JSON.stringify(other)}} ${jsxEsc(post)}</p>`,
        `<p>${jsxEsc(pre)} {gender === "f" ? ${JSON.stringify(one)} : ${JSON.stringify(other)}} ${jsxEsc(post)}</p>`,
      ]) {
        for (const m of messages(jsx)) {
          if (/plural|select/.test(m)) built++;
          expect(() => icuParse(m), `${jsx}\n→ ${m}`).not.toThrow();
        }
      }
    }
    expect(built).toBeGreaterThan(400); // the fuzz really exercised choice runs
  });
});

describe("choice + markup in one sentence", () => {
  it("the shared tag repeats in every branch with ONE render function", () => {
    const jsx = `<p>{count} {count === 1 ? "plan" : "plans"} available.<br />See <a href="/faq">the FAQ</a>.</p>`;
    expect(messages(jsx)).toEqual([
      "{count, plural, =1 {# plan available.<br></br>See <a>the FAQ</a>.} other {# plans available.<br></br>See <a>the FAQ</a>.}}",
    ]);
    const out = applyAll(jsx);
    expect((out.match(/br: \(\) => <br \/>/g) ?? []).length).toBe(1);
    expect((out.match(/a: \(chunks\) =>/g) ?? []).length).toBe(1);
    expect(out).toContain("t.rich(");
    expect(() => icuParse(messages(jsx)[0])).not.toThrow();
  });
});

describe("a sentence that shares its element with other blocks", () => {
  it("forms its own run around a block that can't join it (the ActivityFeed <li>)", () => {
    const jsx = `<ul>{items.map((it: any) => (
          <li key={it.id}>
            <strong>{it.actor}</strong> deployed {it.files === 1 ? "1 file" : \`\${it.files} files\`} to production.
            <span>{it.gender === "female" ? "She" : it.gender === "male" ? "He" : "They"} will be notified.</span>
            <button>Undo</button>
          </li>
        ))}</ul>`;
    const src = `export function C({ items }: any) {\n  return (\n    <div>\n      ${jsx}\n    </div>\n  );\n}\n`;
    const out = recordCandidates(src, "C.tsx").map((c) => c.sanitized);
    expect(out).toEqual([
      "{count, plural, =1 {<strong>{actor}</strong> deployed 1 file to production.} other {<strong>{actor}</strong> deployed # files to production.}}",
      "{gender, select, female {She will be notified.} male {He will be notified.} other {They will be notified.}}",
      "Undo",
    ]);
    const hashes = new Set(recordCandidates(src, "C.tsx").map((c) => c.hash));
    const applied = transformSource(src, "C.tsx", { knownHashes: hashes, format: "next-intl" }).output;
    expect(() => babelParse(applied, { sourceType: "module", plugins: ["jsx", "typescript"] })).not.toThrow();
    expect(applied).toContain("count: it.files");
    expect(applied).toContain("actor: it.actor");
  });

  it("no regression: a separator between two halves of ONE sentence still falls back", () => {
    const out = messages(`<p>Click {renderIcon()} to continue</p>`);
    expect(out).toEqual(["Click", "to continue"]);
  });
});

describe("R7 review", () => {
  it("#1 a value used in only ONE branch is not lifted (it would run unconditionally)", () => {
    const src = `export function C({ state }: any) {\n  return <p>Upload {state.kind === "error" ? \`failed: \${state.error.message}\` : "succeeded"}.</p>;\n}\n`;
    const out = recordCandidates(src, "C.tsx").map((c) => c.sanitized);
    expect(out.some((m) => m.includes("select"))).toBe(false);
    const hashes = new Set(recordCandidates(src, "C.tsx").map((c) => c.hash));
    const applied = transformSource(src, "C.tsx", { knownHashes: hashes, format: "next-intl" }).output;
    // Falls back per branch: the value stays INSIDE the branch that guards it.
    expect(applied).toMatch(/=== "error" \? t\("[^"]+", \{ message: state\.error\.message \}\) : t\(/);
  });

  it("#1 …but a branch value that also appears outside the choice is fine", () => {
    expect(messages(`<p>{user.name}: {gender === "f" ? \`she, \${user.name}\` : "they"} replied</p>`)).toEqual([
      "{gender, select, f {{name}: she, {name} replied} other {{name}: they replied}}",
    ]);
  });

  it("#2 a hyphenated select key falls back (ICU rejects it)", () => {
    const out = messages(`<p>Status {gender === "in-progress" ? "running" : "idle"} now</p>`);
    expect(out.some((m) => m.includes("select"))).toBe(false);
    for (const m of out) expect(() => icuParse(m)).not.toThrow();
  });

  it("i18next: a static string with braces doesn't join a run (would become a placeholder)", () => {
    const out = recordCandidates(
      `export function C({ user }: any) { return <p>Hi {user.name}, see {"{docs}"}</p>; }`,
      "C.tsx",
      { richText: false, plural: false, icu: false },
    ).map((c) => c.sanitized);
    expect(out).not.toContain("Hi {name}, see {docs}");
  });
});
