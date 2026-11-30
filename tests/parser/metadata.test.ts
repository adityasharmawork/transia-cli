import { describe, it, expect } from "vitest";
import { parse as babelParse } from "@babel/parser";
import { recordCandidates } from "../../src/parser/candidates";
import { transformSource } from "../../src/commands/apply";

// R7 / audit E2-9: Next.js `metadata` (page <title>, meta description) is
// SEO-critical copy. Extract it, and apply by turning the static export into a
// `generateMetadata` that reads translations on the server.

const PAGE = `import type { Metadata } from "next";

export const metadata: Metadata = {
  title: "Pricing plans",
  description: "Simple pricing for teams of every size.",
  openGraph: { title: "Pricing that scales", description: "Start free, upgrade anytime." },
  robots: "index, follow",
};

export default function Page() {
  return <h1>Choose your plan</h1>;
}
`;

const texts = (src: string, file = "app/pricing/page.tsx", icu = true) =>
  recordCandidates(src, file, { richText: icu, plural: icu, icu }).map((c) => [c.role, c.sanitized]);

const applyAll = (src: string, file = "app/pricing/page.tsx") => {
  const hashes = new Set(recordCandidates(src, file).map((c) => c.hash));
  return transformSource(src, file, { knownHashes: hashes, format: "next-intl" });
};

describe("E2-9 — metadata extraction", () => {
  it("extracts title, description and their openGraph/twitter variants (not robots etc.)", () => {
    expect(texts(PAGE)).toEqual([
      ["metadata", "Pricing plans"],
      ["metadata", "Simple pricing for teams of every size."],
      ["metadata", "Pricing that scales"],
      ["metadata", "Start free, upgrade anytime."],
      ["jsx-text", "Choose your plan"],
    ]);
  });

  it("title.default / title.absolute are copy; title.template ('%s | Acme') is not", () => {
    const src = `export const metadata = { title: { default: "Acme Dashboard", template: "%s | Acme", absolute: "Acme Home" } };\nexport default function L({ children }: any) { return children; }\n`;
    expect(texts(src, "app/layout.tsx").map(([, t]) => t)).toEqual(["Acme Dashboard", "Acme Home"]);
  });

  it("only in Next page/layout files", () => {
    expect(texts(PAGE, "src/lib/seo.tsx").filter(([r]) => r === "metadata")).toEqual([]);
  });

  it("not for i18next (no server translator to read it)", () => {
    expect(texts(PAGE, "app/pricing/page.tsx", false).filter(([r]) => r === "metadata")).toEqual([]);
  });

  it("tells the translator what it is", () => {
    const c = recordCandidates(PAGE, "app/pricing/page.tsx").find((c) => c.role === "metadata");
    expect(c?.autoContext ?? "").toMatch(/title|search/i);
  });
});

describe("E2-9 — metadata apply → generateMetadata", () => {
  it("rewrites the export into an async generateMetadata reading getTranslations", () => {
    const { output, wrapped } = applyAll(PAGE);
    expect(wrapped).toBe(5);
    expect(output).toContain("export async function generateMetadata(): Promise<Metadata> {");
    expect(output).toMatch(/const t = await getTranslations\(\);\s+return \{/);
    expect(output).toMatch(/title: t\("pricing_plans_[0-9a-f]+"\)/);
    expect(output).toContain(`robots: "index, follow"`);
    expect(output).not.toContain("export const metadata");
    expect(output).toContain(`import { getTranslations } from "next-intl/server";`);
    expect((output.match(/from "next-intl\/server"/g) ?? []).length).toBe(1);
    expect(() => babelParse(output, { sourceType: "module", plugins: ["jsx", "typescript"] })).not.toThrow();
  });

  it("keeps `satisfies Metadata` and works without a type annotation", () => {
    const src = `export const metadata = {\n  title: "About us",\n} satisfies Metadata;\nexport default function Page() { return null; }\n`;
    const { output } = applyAll(src, "app/about/page.tsx");
    expect(output).toContain("export async function generateMetadata() {");
    expect(output).toMatch(/return \{\s+title: t\("about_us_[0-9a-f]+"\),\s+\} satisfies Metadata;/);
  });

  it("leaves a file alone when generateMetadata already exists, and reports it", () => {
    const src = PAGE + `\nexport async function generateMetadata() { return {}; }\n`;
    const { output, skippedComponents } = applyAll(src);
    expect(output).toContain(`title: "Pricing plans"`);
    expect(skippedComponents.join(" ")).toMatch(/metadata/i);
  });

  it("reuses an existing getTranslations import (incl. an alias)", () => {
    const src = `import { getTranslations as gt } from "next-intl/server";\n` + PAGE;
    const { output } = applyAll(src);
    expect(output).toContain("const t = await gt();");
    expect((output.match(/next-intl\/server/g) ?? []).length).toBe(1);
  });
});

describe("R7 review — metadata edge cases", () => {
  it("#3 no trailing semicolon (semi: false) still rewrites, and the page's JSX is applied", () => {
    const src = `export const metadata = {\n  title: "Pricing plans"\n}\n\nexport default function Page() {\n  return <h1>Choose your plan</h1>\n}\n`;
    const { output, wrapped } = applyAll(src);
    expect(wrapped).toBe(2);
    expect(output).toContain("export async function generateMetadata() {");
    expect(() => babelParse(output, { sourceType: "module", plugins: ["jsx", "typescript"] })).not.toThrow();
  });

  it("a line continuation inside a string doesn't break the rewrite", () => {
    const src = `export const metadata = {\n  title: "Pricing plans",\n  description: "Simple pricing \\\nfor everyone",\n};\nexport default function Page() { return null; }\n`;
    const { output } = applyAll(src);
    expect(output).toContain("generateMetadata");
    expect(() => babelParse(output, { sourceType: "module", plugins: ["jsx", "typescript"] })).not.toThrow();
  });

  it("`as const` on a value isn't extracted (t() as const is a type error)", () => {
    const src = `export const metadata = { title: "Pricing plans" as const, description: "Plans for teams" };\nexport default function P() { return null; }\n`;
    expect(texts(src).map(([, t]) => t)).toEqual(["Plans for teams"]);
  });

  it("metadata referenced elsewhere in the file is left alone and reported", () => {
    const src = `export const metadata = { title: "Pricing plans" };\nexport default function Page() {\n  return <h1>{metadata.title}</h1>;\n}\n`;
    const { output, skippedComponents } = applyAll(src);
    expect(output).toContain("export const metadata");
    expect(skippedComponents.join(" ")).toMatch(/metadata/);
  });
});
