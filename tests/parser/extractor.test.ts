import { describe, it, expect } from "vitest";
import { extractStringsFromSource } from "../../src/parser/extractor";

describe("extractStringsFromSource (recorder + classifier)", () => {
  const src = `function A(){
    return (
      <div data-x="skip-me">
        {status === "active" ? <p>Welcome back</p> : null}
        <img tooltip="Helpful hint" alt="Logo image" />
      </div>
    );
  }`;

  const originals = () =>
    extractStringsFromSource(src, "A.tsx").strings.map((s) => s.original);

  it("extracts plain JSX copy", () => {
    expect(originals()).toContain("Welcome back");
  });

  it("drops strings used in a comparison (no more logic-string extraction)", () => {
    expect(originals()).not.toContain("active");
  });

  it("extracts allow-listed copy attributes (tooltip, alt)", () => {
    expect(originals()).toContain("Helpful hint");
    expect(originals()).toContain("Logo image");
  });

  it("still excludes non-copy/data-* attribute values", () => {
    expect(originals()).not.toContain("skip-me");
  });

  it("honors excludeAttributes on the extract path (so extract and apply agree)", () => {
    const withExclude = extractStringsFromSource(src, "A.tsx", ["tooltip"]).strings.map(
      (s) => s.original,
    );
    expect(withExclude).not.toContain("Helpful hint"); // tooltip now excluded
    expect(withExclude).toContain("Logo image"); // alt still included
  });
});

describe("extractStringsFromSource — referenced keys and parse errors (R2a review)", () => {
  it("collects keys passed to translator calls (t, t.rich, renamed hooks)", () => {
    const src = `function A(){ const tTransia = useTranslations();
      return <div>{t("welcome_home_33efc2")}{t.rich("terms_text_abc123", { a: (c) => <a>{c}</a> })}{tTransia("popular_tags_6f5a51")}</div>; }`;
    const referencedKeys = new Set<string>();
    extractStringsFromSource(src, "A.tsx", [], { referencedKeys });
    expect([...referencedKeys]).toEqual(
      expect.arrayContaining(["welcome_home_33efc2", "terms_text_abc123", "popular_tags_6f5a51"]),
    );
  });

  it("reports a file that fails to parse as an error (so --prune can refuse)", () => {
    const result = extractStringsFromSource(`function A(){ return <p>Hello there</p`, "A.tsx");
    expect(result.errors.length).toBeGreaterThan(0);
  });
});

describe("extractStringsFromSource — merged per-string context", () => {
  const ctxOf = (source: string, original: string) =>
    extractStringsFromSource(source, "A.tsx").strings.find((s) => s.original === original)?.context;

  it("combines the auto role hint with an explicit transia-context note", () => {
    const src = `function A(){ return (<div>
      {/* transia-context: checkout CTA */}
      <button>Place order</button>
    </div>); }`;
    const ctx = ctxOf(src, "Place order");
    expect(ctx).toContain("button label");
    expect(ctx).toContain("checkout CTA");
  });

  it("uses the auto hint alone when there is no comment", () => {
    expect(ctxOf(`function A(){ return <img alt="A smiling team" />; }`, "A smiling team")).toBe(
      "image alt text",
    );
  });

  it("leaves context null for generic text with no hint and no comment", () => {
    expect(
      ctxOf(`function A(){ return <p>An ordinary sentence of copy</p>; }`, "An ordinary sentence of copy"),
    ).toBeNull();
  });
});
