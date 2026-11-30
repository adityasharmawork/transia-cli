import { describe, it, expect } from "vitest";
import { parse as babelParse } from "@babel/parser";
import { parse as icuParse } from "@formatjs/icu-messageformat-parser";
import { recordCandidates } from "../../src/parser/candidates";
import { transformSource } from "../../src/commands/apply";

// R7 / audit E2-2: everyday real-world JSX — Prettier's `{" "}`, `<br />`, an
// inline element wrapping a value, a formatted value — must stay ONE message,
// not 4–5 fragments with English word order pinned. BP-8: multi-line text keys
// must not depend on indentation.

const wrap = (jsx: string, props = "name, actor, renewal, start, end, items, user") =>
  `export function C({ ${props} }: any) {\n  return (\n    <div>\n      ${jsx}\n    </div>\n  );\n}\n`;

const messages = (jsx: string, nextIntl = true) =>
  recordCandidates(wrap(jsx), "C.tsx", { richText: nextIntl, plural: nextIntl, icu: nextIntl }).map((c) => c.sanitized);

const applyAll = (jsx: string) => {
  const src = wrap(jsx);
  const hashes = new Set(recordCandidates(src, "C.tsx").map((c) => c.hash));
  return transformSource(src, "C.tsx", { knownHashes: hashes, format: "next-intl" }).output;
};

describe("E2-2 — Prettier's {\" \"} is text, not a bail", () => {
  it("rich: links joined by {\" \"} stay one sentence with the trailing period", () => {
    const out = messages(
      `<p>By continuing you agree to our <Link href="/terms">Terms</Link> and{" "}<Link href="/privacy">Privacy</Link>.</p>`,
    );
    expect(out).toEqual(["By continuing you agree to our <Link>Terms</Link> and <Link2>Privacy</Link2>."]);
  });

  it("compound: {\" \"} next to a placeholder", () => {
    expect(messages(`<p>Hello{" "}{name}, welcome back</p>`)).toEqual(["Hello {name}, welcome back"]);
  });

  it("plain text wrapped by Prettier is one message", () => {
    expect(messages(`<p>By continuing you agree{" "}to our terms of service.</p>`)).toEqual([
      "By continuing you agree to our terms of service.",
    ]);
  });

  it("a trailing {\" \"} alone doesn't turn plain text into a run", () => {
    const src = wrap(`<p>Hello world{" "}</p>`);
    const [c] = recordCandidates(src, "C.tsx");
    expect(c.role).toBe("jsx-text");
    expect(c.sanitized).toBe("Hello world");
  });

  it("i18next (no rich text): {\" \"} still joins a compound", () => {
    expect(messages(`<p>Hello{" "}{name}, welcome back</p>`, false)).toEqual(["Hello {name}, welcome back"]);
  });
});

describe("E2-2 — <br /> inside a sentence", () => {
  it("becomes a <br></br> tag in one message, rendered by a void render function", () => {
    const jsx = `<p>Run the command to publish.<br />It takes about a minute.</p>`;
    expect(messages(jsx)).toEqual(["Run the command to publish.<br></br>It takes about a minute."]);
    const out = applyAll(jsx);
    expect(out).toContain(`br: () => <br />`);
    expect(() => babelParse(out, { sourceType: "module", plugins: ["jsx", "typescript"] })).not.toThrow();
  });

  it("the message parses with next-intl's ICU parser", () => {
    const [m] = messages(`<p>First line.<br />Second <strong>bold</strong> line.</p>`);
    expect(() => icuParse(m)).not.toThrow();
  });
});

describe("E2-2 — a value inside an inline element", () => {
  it("<strong>{actor}</strong> stays in the sentence", () => {
    const jsx = `<p>Assigned to <strong>{actor}</strong> yesterday</p>`;
    expect(messages(jsx)).toEqual(["Assigned to <strong>{actor}</strong> yesterday"]);
    const out = applyAll(jsx);
    expect(out).toContain(`strong: (chunks) => <strong>{chunks}</strong>`);
    expect(out).toContain(`actor: actor`);
  });

  it("mixed text and value inside the tag", () => {
    expect(messages(`<p>Signed in as <b>{user.name} (admin)</b>.</p>`)).toEqual([
      "Signed in as <b>{name} (admin)</b>.",
    ]);
  });
});

describe("E2-2 — formatted values (calls) become placeholders", () => {
  it("formatDate(x) → {x}", () => {
    const jsx = `<p>Your plan renews on {formatDate(renewal)}.</p>`;
    expect(messages(jsx)).toEqual(["Your plan renews on {renewal}."]);
    expect(applyAll(jsx)).toContain(`renewal: formatDate(renewal)`);
  });

  it("x.toLocaleDateString(…) → {x}", () => {
    const jsx = `<p>Renews on {renewal.toLocaleDateString("en-US")}.</p>`;
    expect(messages(jsx)).toEqual(["Renews on {renewal}."]);
    expect(applyAll(jsx)).toContain(`renewal: renewal.toLocaleDateString("en-US")`);
  });

  it("two formatted values of different variables get distinct names", () => {
    expect(messages(`<p>From {formatDate(start)} to {formatDate(end)} only</p>`)).toEqual([
      "From {start} to {end} only",
    ]);
  });

  it("an expression that may render markup is NOT lifted into t() (still falls back)", () => {
    for (const jsx of [
      `<p>See {renderLink()} for details</p>`,
      `<p>Items: {items.map((i: any) => <b key={i}>{i}</b>)} in total</p>`,
      `<p>Hi {user ? <b>{name}</b> : "guest"} there</p>`,
    ]) {
      const out = messages(jsx);
      expect(out.some((m) => /\{\w+\}/.test(m) && m.length > 20), jsx).toBe(false);
    }
  });
});

describe("BP-8 — multi-line text keys don't depend on indentation", () => {
  it("collapses newlines + indentation the way React renders them", () => {
    const jsx = `<p>\n        Multi-line text that\n        wraps onto a second line\n      </p>`;
    expect(messages(jsx)).toEqual(["Multi-line text that wraps onto a second line"]);
  });

  it("re-indenting the same text yields the same hash", () => {
    const a = recordCandidates(wrap(`<p>\n  Some long copy that\n  wraps here\n</p>`), "C.tsx")[0];
    const b = recordCandidates(wrap(`<p>\n            Some long copy that\n            wraps here\n          </p>`), "C.tsx")[0];
    expect(a.hash).toBe(b.hash);
  });
});
