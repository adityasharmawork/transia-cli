import { describe, it, expect } from "vitest";
import { parse } from "@babel/parser";
import { transformSource } from "../../src/commands/apply";
import { recordCandidates } from "../../src/parser/candidates";
import { isLikelyUserFacing } from "../../src/parser/classify";

const parseOk = (s: string) => {
  try {
    parse(s, { sourceType: "module", plugins: ["jsx", "typescript"] });
    return true;
  } catch {
    return false;
  }
};

/** Simulate "already translated" by treating every user-facing site as known. */
const knownFrom = (src: string) =>
  new Set(
    recordCandidates(src, "T.tsx")
      .filter((c) => isLikelyUserFacing(c, []))
      .map((c) => c.hash),
  );

const run = (src: string) =>
  transformSource(src, "T.tsx", { knownHashes: knownFrom(src), format: "next-intl" }).output;

describe("apply transformSource — corruption regressions", () => {
  it("A1: a logic string in a comparison is left byte-for-byte intact", () => {
    const src = `function A(){ return <div>{status === "active" ? <p>Welcome back</p> : null}</div>; }`;
    const out = run(src);
    expect(out).toContain(`=== "active"`);
    expect(out).not.toContain("Welcome back");
    expect(out).toMatch(/\{t\("[^"]+"\)\}/);
  });

  it("A3: every component in a multi-component file gets a hook", () => {
    const src = `function A(){ return <p>Alpha text</p>; }\nfunction B(){ return <p>Beta text</p>; }`;
    const out = run(src);
    expect((out.match(/useTranslations\(\)/g) || []).length).toBe(2);
  });

  it("A4: an async server component uses getTranslations, not useTranslations", () => {
    const src = `async function Page(){ return <p>Hello page</p>; }`;
    const out = run(src);
    expect(out).toContain("getTranslations");
    expect(out).not.toContain("useTranslations");
  });

  it("A5: an existing `t` binding (map param) is never shadowed", () => {
    const src = `function A(){ const items = []; return <ul>{items.map((t) => <li>Row label</li>)}</ul>; }`;
    const out = run(src);
    expect(out).toContain("tTransia");
    expect(out).toMatch(/tTransia\("[^"]+"\)/);
  });

  it("A6: the hook import is inserted below \"use client\"", () => {
    const src = `"use client";\nimport React from "react";\nfunction A(){ return <p>Hi there now</p>; }`;
    const out = run(src);
    const useClient = out.indexOf('"use client"');
    const importPos = out.indexOf('from "next-intl"');
    expect(importPos).toBeGreaterThan(-1);
    expect(useClient).toBeLessThan(importPos);
  });

  it("A8: a second apply with no source change is a no-op (idempotent)", () => {
    const src = `function A(){ return <p>Once more here</p>; }`;
    const first = run(src);
    const second = transformSource(first, "T.tsx", {
      knownHashes: knownFrom(first),
      format: "next-intl",
    }).output;
    expect(second).toBe(first);
  });

  it("does not wrap a user-facing string that has no known translation yet", () => {
    const src = `function A(){ return <p>Untranslated string</p>; }`;
    const out = transformSource(src, "T.tsx", { knownHashes: new Set(), format: "next-intl" }).output;
    expect(out).toBe(src);
  });

  it("R1: single-line block body — hook is inserted INSIDE the body, before return", () => {
    // Trailing newline AFTER the closing brace is the trigger: the first \n
    // after `{` must not be mistaken for an in-body insertion point.
    const src = `export function Badge() { return <span>New here</span>; }\nconst other = 1;\n`;
    const out = run(src);
    expect(out).toContain("useTranslations");
    expect(out.indexOf("const t =")).toBeLessThan(out.indexOf("return"));
    expect(parseOk(out)).toBe(true);
  });

  it("R2: a string consumed by .includes() is not wrapped (control flow preserved)", () => {
    const src = `function A(){ return <div>{tabs.includes("Active") ? <span>Shown here</span> : null}</div>; }`;
    const out = run(src);
    expect(out).toContain(`includes("Active")`);
    expect(out).not.toContain("Shown here");
  });

  it("R3: an attribute already using an expression container gets single braces, not double", () => {
    const src = `function A(){ return <img title={"Logo pic here"} />; }`;
    const out = run(src);
    expect(out).toContain("title={t(");
    expect(out).not.toContain("title={{");
    expect(parseOk(out)).toBe(true);
  });

  it("R4: an implicit-return arrow component is wrapped into a block with a hook", () => {
    const src = `export const B = () => <button>Click me now</button>;`;
    const out = run(src);
    expect(out).toContain("useTranslations");
    expect(out).not.toContain("<button>Click me now</button>");
    expect(parseOk(out)).toBe(true);
  });

  it("R4b: a parenthesized implicit-return arrow is wrapped OUTSIDE its parens (R3)", () => {
    const src = `export const C = () => (<button>Done it now</button>);`;
    const res = transformSource(src, "T.tsx", { knownHashes: knownFrom(src), format: "next-intl" });
    expect(res.output).toMatch(
      /export const C = \(\) => \{ const t = useTranslations\(\); return \(<button>\{t\("[^"]+"\)\}<\/button>\); \};/,
    );
    expect(res.skippedComponents).toEqual([]);
    expect(parseOk(res.output)).toBe(true);
  });
});

describe("apply transformSource — compound interpolation (F5)", () => {
  it("wraps a text+interpolation sentence into one t() call with a value placeholder", () => {
    const src = `function A(){ const userName='x'; return <p>Welcome back, {userName}!</p>; }`;
    const out = run(src);
    expect(out).toMatch(/\{t\("welcome_back_username_[a-z0-9]{6}", \{ userName: userName \}\)\}/);
    expect(out).not.toContain("Welcome back"); // the raw sentence is gone
    expect(out).toContain("useTranslations");
    expect(parseOk(out)).toBe(true);
  });

  it("de-duplicates a repeated placeholder in the values object", () => {
    const src = `function A(){ const name='x'; return <p>Hi {name}, bye {name}</p>; }`;
    const out = run(src);
    expect(out).toContain("{ name: name }");
    expect(out).not.toContain("name: name, name: name");
    expect(parseOk(out)).toBe(true);
  });

  it("passes a member expression as the placeholder value", () => {
    const src = `function A(){ const user={firstName:'x'}; return <p>Hi {user.firstName}</p>; }`;
    const out = run(src);
    expect(out).toContain("{ firstName: user.firstName }");
    expect(parseOk(out)).toBe(true);
  });

  it("emits BOTH values when two interpolations share a leaf name", () => {
    const src = `function A(){ const sender={name:'a'},receiver={name:'b'}; return <p>From {sender.name} to {receiver.name}</p>; }`;
    const out = run(src);
    expect(out).toContain("{ name: sender.name, name2: receiver.name }");
    expect(out).not.toMatch(/\{ name: \w+\.name \}/); // not collapsed to one value
    expect(parseOk(out)).toBe(true);
  });
});

describe("apply transformSource — rich text with markup (F4)", () => {
  it("wraps a sentence with links into one t.rich() call with render functions", () => {
    const src = `function A(){ return <p>Agree to our <a href="/terms">Terms</a> and <a href="/privacy">Privacy</a>.</p>; }`;
    const out = run(src);
    expect(out).toContain(`.rich("`);
    expect(out).toContain(`a: (chunks) => <a href="/terms">{chunks}</a>`);
    expect(out).toContain(`a2: (chunks) => <a href="/privacy">{chunks}</a>`);
    expect(out).toContain("useTranslations");
    expect(out).not.toContain(">Terms<"); // the raw inline markup is gone from the body
    expect(parseOk(out)).toBe(true);
  });

  it("passes interpolation values alongside the tag render functions", () => {
    const src = `function A(){ const name='x'; return <p>Hi {name}, see <a href="/t">Terms</a></p>; }`;
    const out = run(src);
    expect(out).toMatch(
      /\.rich\("[^"]+", \{ a: \(chunks\) => <a href="\/t">\{chunks\}<\/a>, name: name \}\)/,
    );
    expect(parseOk(out)).toBe(true);
  });

  it("is idempotent — a second apply with no source change is a no-op", () => {
    const src = `function A(){ return <p>Read our <a href="/terms">Terms</a> today</p>; }`;
    const first = run(src);
    const second = transformSource(first, "T.tsx", {
      knownHashes: knownFrom(first),
      format: "next-intl",
    }).output;
    expect(second).toBe(first);
  });

  it("wraps a plural ternary into a t() call with a plural message key", () => {
    const src = `function A(){ const count=3; return <p>{count === 1 ? "1 item" : \`\${count} items\`}</p>; }`;
    const out = run(src);
    expect(out).toMatch(/\{t\("[^"]+", \{ count: count \}\)\}/);
    expect(out).not.toContain('"1 item"'); // the ternary branches are gone from the body
    expect(out).toContain("useTranslations");
    expect(parseOk(out)).toBe(true);
  });

  it("is idempotent for a plural ternary (second apply is a no-op)", () => {
    const src = `function A(){ const count=3; return <p>{count === 1 ? "1 item" : \`\${count} items\`}</p>; }`;
    const first = run(src);
    const second = transformSource(first, "T.tsx", {
      knownHashes: knownFrom(first),
      format: "next-intl",
    }).output;
    expect(second).toBe(first);
  });

  it("does NOT emit t.rich for i18next projects (falls back to per-node t())", () => {
    const src = `function A(){ return <p>Agree to our <a href="/terms">Terms</a> please</p>; }`;
    // i18next has no t.rich; known hashes come from the per-node (non-rich) recording
    const known = new Set(
      recordCandidates(src, "T.tsx", { richText: false })
        .filter((c) => isLikelyUserFacing(c, []))
        .map((c) => c.hash),
    );
    const out = transformSource(src, "T.tsx", { knownHashes: known, format: "i18next" }).output;
    expect(out).not.toContain(".rich(");
    expect(out).toContain("useTranslation"); // react-i18next hook
    expect(out).toMatch(/\{t\("[^"]+"\)\}/); // per-node t() calls instead
    expect(parseOk(out)).toBe(true);
  });
});

describe("apply transformSource — entities at text edges (audit BP-2)", () => {
  // Babel's JSXText value is entity-DECODED, but spans are RAW source offsets:
  // `&nbsp;` is 6 bytes in source, 1 char decoded. Trimming the decoded value and
  // using that length as a raw offset left a stray `;` / `&` rendered in every locale.
  it("keeps a trailing &nbsp; outside the call, with no stray ';'", () => {
    const out = run(`function A(){ return <p>Hello world&nbsp;</p>; }`);
    expect(out).toMatch(/<p>\{t\("[^"]+"\)\}&nbsp;<\/p>/);
  });

  it("keeps a leading &nbsp; outside the call, with no stray '&'", () => {
    const out = run(`function A(){ return <p>&nbsp;Good morning</p>; }`);
    expect(out).toMatch(/<p>&nbsp;\{t\("[^"]+"\)\}<\/p>/);
  });

  it("handles numeric whitespace entities and keeps inner entities in the message", () => {
    const out = run(`function A(){ return <p>&#160;Tom &amp; Jerry&#xA0;</p>; }`);
    expect(out).toMatch(/<p>&#160;\{t\("[^"]+"\)\}&#xA0;<\/p>/);
  });

  it("compound and rich runs trim edge entities the same way", () => {
    const compound = run(`function A({ name }: any){ return <p>Welcome {name}, nice to see you&nbsp;</p>; }`);
    expect(compound).toMatch(/\}\)\}&nbsp;<\/p>/);
    const rich = run(`function A(){ return <p>Read the <a href="/d">docs</a> now&nbsp;</p>; }`);
    expect(rich).toMatch(/\}\)\}&nbsp;<\/p>/);
    expect(parseOk(compound) && parseOk(rich)).toBe(true);
  });
});

describe("apply transformSource — E2-4 render positions (E2E 2026-11-29 regressions)", () => {
  // The exact shapes that made the E2E app return HTTP 500 in es/de/ja and render a
  // password field as plain text. Non-copy sites must come through byte-identical.
  const pricing = `export function PricingTable({ yearly, price, renewal }: any) {
  return (
    <section>
      <td>{new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" }).format(price)}</td>
      <p>Your plan renews on {renewal.toLocaleDateString("en-US", { dateStyle: "long" })}.</p>
      <p className={yearly ? "badge badge-green" : "badge"}>{yearly ? "Best value" : "Most flexible"}</p>
      <input type={yearly ? "password" : "text"} placeholder="Your password" />
      <a href={\`/docs/\${price}\`} data-testid={\`nav-\${price}\`}>Read the docs</a>
    </section>
  );
}`;

  it("leaves Intl options, className/type/href/data-testid ternaries+templates untouched", () => {
    const out = run(pricing);
    for (const kept of [
      `new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" })`,
      `toLocaleDateString("en-US", { dateStyle: "long" })`,
      `className={yearly ? "badge badge-green" : "badge"}`,
      `type={yearly ? "password" : "text"}`,
      "href={`/docs/${price}`}",
      "data-testid={`nav-${price}`}",
    ]) {
      expect(out).toContain(kept);
    }
    // …while the real copy is still translated.
    expect(out).not.toContain(`"Best value"`);
    expect(out).not.toContain(`"Your password"`);
    expect(out).not.toContain(">Read the docs<");
    expect(parseOk(out)).toBe(true);
  });

  it("does not re-wrap an existing namespaced translator call (tNav)", () => {
    const src = `import { useTranslations } from "next-intl";
export function Nav() {
  const tNav = useTranslations("nav");
  return <a href="/">{tNav("home")}</a>;
}`;
    expect(run(src)).toBe(src);
  });

  it("is idempotent on its own output", () => {
    const once = run(pricing);
    expect(run(once)).toBe(once);
  });

  it("a ternary inside a template's ${} no longer makes the whole file skip (overlap)", () => {
    const src = "function A({ n }: any){ return <div><p>Hello there</p><p>{`${n} ${n === 1 ? \"item\" : \"items\"} selected`}</p></div>; }";
    const out = run(src);
    expect(out).not.toContain(">Hello there<"); // the rest of the file is still applied
    expect(parseOk(out)).toBe(true);
  });

  it("honors includeAttributes on the apply path (extract/apply symmetry)", () => {
    const src = `function A(){ return <Card blurb="A short summary" />; }`;
    const known = new Set(
      recordCandidates(src, "T.tsx").filter((c) => isLikelyUserFacing(c, [], ["blurb"])).map((c) => c.hash),
    );
    const withInclude = transformSource(src, "T.tsx", {
      knownHashes: known,
      format: "next-intl",
      includeAttributes: ["blurb"],
    }).output;
    expect(withInclude).toMatch(/blurb=\{t\("[^"]+"\)\}/);
    const without = transformSource(src, "T.tsx", { knownHashes: known, format: "next-intl" }).output;
    expect(without).toBe(src);
  });
});
