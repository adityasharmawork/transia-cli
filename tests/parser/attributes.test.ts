import { describe, it, expect } from "vitest";
import { isExcludedAttribute, isCopyAttribute } from "../../src/parser/attributes";

describe("isExcludedAttribute — structural attributes (E2E finding F2)", () => {
  // lang is set from the active locale (<html lang={locale}>), not translated —
  // extracting it produced <html lang={t("en_...")}> in the E2E.
  it("excludes the lang attribute", () => {
    expect(isExcludedAttribute("lang")).toBe(true);
  });

  it("keeps other structural attributes excluded", () => {
    for (const a of ["dir", "charSet", "href", "className", "id", "role"]) {
      expect(isExcludedAttribute(a)).toBe(true);
    }
  });

  it("still translates user-facing attributes", () => {
    for (const a of ["placeholder", "title", "alt", "aria-label", "label"]) {
      expect(isExcludedAttribute(a)).toBe(false);
    }
  });
});

describe("isCopyAttribute — allow-list (E2-4)", () => {
  it("rejects anything not on the allow-list (enum props, SVG, config attrs)", () => {
    for (const a of ["variant", "size", "side", "loading", "sizes", "inputMode", "d", "fill", "strategy", "i18nKey"]) {
      expect(isCopyAttribute(a)).toBe(false);
    }
  });

  it("treats content= as copy except on <meta>", () => {
    expect(isCopyAttribute("content", "Tooltip")).toBe(true);
    expect(isCopyAttribute("content", "meta")).toBe(false);
  });

  it("include adds, exclude removes, exclude wins", () => {
    expect(isCopyAttribute("blurb", undefined, { include: ["blurb"] })).toBe(true);
    expect(isCopyAttribute("alt", undefined, { exclude: ["alt"] })).toBe(false);
    expect(isCopyAttribute("alt", undefined, { include: ["alt"], exclude: ["alt"] })).toBe(false);
  });
});
