import { describe, it, expect } from "vitest";
import { extractStringsFromSource } from "../../src/parser/extractor";

// E2-4 (e2e-findings-2.md): only literals that actually RENDER — or feed a copy
// attribute on the allow-list — are translatable. Every negative below was
// extracted (and rewritten to t()) before, which crashed or broke the app in
// non-source locales.

const wrap = (jsx: string) =>
  `export function C({ c, slug, id, n, user, items, active }: any) {\n  return (\n    <div>\n      ${jsx}\n    </div>\n  );\n}\n`;

const extracted = (jsx: string, opts: { include?: string[]; exclude?: string[] } = {}) =>
  extractStringsFromSource(wrap(jsx), "C.tsx", opts.exclude ?? [], {
    richText: true,
    plural: true,
    includeAttributes: opts.include,
  }).strings.map((s) => s.original);

describe("render positions — non-UI strings inside JSX expressions are NOT extracted", () => {
  it("skips Intl / formatter options (RangeError in translated locales)", () => {
    const out = extracted(
      `<p>{new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" }).format(n)}</p>
      <p>{d.toLocaleDateString("en-GB", { dateStyle: "long", hour: "2-digit" })}</p>
      <p>{fmt(n, { unit: "kilobyte", style: "unit" })}</p>`,
    );
    for (const s of ["en-US", "currency", "en-GB", "long", "2-digit", "kilobyte", "unit"]) {
      expect(out).not.toContain(s);
    }
  });

  it("skips call arguments, including existing translator calls (no re-wrapping)", () => {
    const out = extracted(`<a>{tNav("home")}</a><p>{tTransia("popular_tags_6f5a51")}</p><p>{formatMoney(n, "Euro amount")}</p>`);
    expect(out).not.toContain("home");
    expect(out).not.toContain("popular_tags_6f5a51");
    expect(out).not.toContain("Euro amount");
  });

  it("skips object-property values (style objects, message descriptors)", () => {
    const out = extracted(
      `<p style={{ color: "red", fontFamily: "Inter Sans" }}>Styled</p>
      <p>{intl.formatMessage({ id: "search_box" })}</p>`,
    );
    expect(out).not.toContain("red");
    expect(out).not.toContain("Inter Sans");
    expect(out).not.toContain("search_box");
    expect(out).toContain("Styled");
  });

  it("skips string literals in TypeScript type positions", () => {
    const out = extracted(
      `<Select<"light theme" | "dark theme"> onValueChange={(v: "monthly plan" | "yearly plan") => v} />`,
    );
    for (const s of ["light theme", "dark theme", "monthly plan", "yearly plan"]) {
      expect(out).not.toContain(s);
    }
  });
});

describe("attribute allow-list — ternary / template / bare values of non-copy attributes are left alone", () => {
  it("does not translate type={c ? 'password' : 'text'} (password would render in clear)", () => {
    const out = extracted(`<input type={c ? "password" : "text"} placeholder="Your password" />`);
    expect(out).not.toContain("password");
    expect(out).not.toContain("text");
    expect(out).toContain("Your password");
  });

  it("does not translate href / className / id / data-testid via ternary or template", () => {
    const out = extracted(
      `<a href={c ? "/settings" : "/login"}>Continue</a>
      <a href={\`/docs/\${slug}\`} className={\`card \${active ? "card active" : "card idle"}\`}>Read the docs</a>
      <p className={c ? "badge badge-green" : "badge"}>Best value</p>
      <input id={\`field-\${id}\`} data-testid={\`nav-\${id}\`} />`,
    );
    for (const s of ["/settings", "/login", "/docs/{slug}", "card {expr0}", "card active", "card idle", "badge badge-green", "badge", "field-{id}", "nav-{id}"]) {
      expect(out).not.toContain(s);
    }
    expect(out).toEqual(expect.arrayContaining(["Continue", "Read the docs", "Best value"]));
  });

  it("does not translate component enum props or intrinsic config attributes", () => {
    const out = extracted(
      `<Button variant="secondary" size="sm">Save changes</Button>
      <Tooltip side="left" align="start" />
      <Toaster position="bottom-right" theme="dark" />
      <ThemeProvider attribute="class" defaultTheme="system" />
      <Script strategy="afterInteractive" />
      <img src="/a.png" alt="Acme logo" loading="lazy" sizes="(max-width: 768px) 100vw, 50vw" />
      <input inputMode="email" autoCapitalize="none" />
      <motion.div animate="visible" />
      <svg fill="none" stroke="currentColor"><path strokeLinecap="round" d="M5 12h14M12 5l7 7-7 7" /></svg>`,
    );
    for (const s of ["secondary", "sm", "left", "start", "bottom-right", "dark", "class", "system", "afterInteractive", "lazy", "(max-width: 768px) 100vw, 50vw", "email", "none", "visible", "currentColor", "round", "M5 12h14M12 5l7 7-7 7"]) {
      expect(out).not.toContain(s);
    }
    expect(out).toEqual(expect.arrayContaining(["Save changes", "Acme logo"]));
  });

  it("does not translate an existing i18n key attribute (<Trans i18nKey>)", () => {
    expect(extracted(`<Trans i18nKey="welcome_banner" />`)).not.toContain("welcome_banner");
  });
});

describe("render positions — real copy is still extracted", () => {
  it("keeps strings that render through ?:, &&, ||, ?? and plain {\"…\"}", () => {
    const out = extracted(
      `<p>{c ? "Yes please" : "No thanks"}</p>
      <p>{user.isAdmin && "You are an admin"}</p>
      <p>{user.nickname || "Anonymous user"}</p>
      <p>{user.title ?? "Untitled draft"}</p>
      <p>{"Literal copy"}</p>
      <p>{("Wrapped copy" as string)}</p>`,
    );
    expect(out).toEqual(
      expect.arrayContaining(["Yes please", "No thanks", "You are an admin", "Anonymous user", "Untitled draft", "Literal copy", "Wrapped copy"]),
    );
  });

  it("keeps a template literal rendered as a child", () => {
    expect(extracted(`<p>{\`Hello \${user.name}\`}</p>`)).toContain("Hello {name}");
  });

  it("keeps copy attributes, also via ternary and template", () => {
    const out = extracted(
      `<button title={c ? "Open menu" : "Close menu"} aria-label={\`Delete \${user.name}\`}>X</button>
      <input placeholder="search" />
      <Field label="Email address" description="We never share it" helperText="Required field" />
      <option label="First choice" />`,
    );
    expect(out).toEqual(
      expect.arrayContaining(["Open menu", "Close menu", "Delete {name}", "search", "Email address", "We never share it", "Required field", "First choice"]),
    );
  });

  it("treats content= as copy except on <meta>", () => {
    const out = extracted(`<Tooltip content="Copy to clipboard" /><meta name="robots" content="noindex, nofollow" />`);
    expect(out).toContain("Copy to clipboard");
    expect(out).not.toContain("noindex, nofollow");
  });

  it("keeps JSX nested inside a .map callback (the walk stops at the nearest container)", () => {
    const out = extracted(`<ul>{items.map((i) => <li key={i} title="Row details">Menu item</li>)}</ul>`);
    expect(out).toEqual(expect.arrayContaining(["Row details", "Menu item"]));
  });
});

describe("review follow-ups (Opus review of the render-positions PR)", () => {
  it("#1 a template with static text owns its ${} strings (no overlapping sites)", () => {
    const out = extracted(`<p>{\`\${n} \${n === 1 ? "item" : "items"} selected\`}</p>`);
    // R13b / A3-12: the ternary is now part of the message (it used to be a
    // `{expr1}` value carrying English "item"/"items" into every locale).
    expect(out).toEqual(["{n, plural, =1 {# item selected} other {# items selected}}"]);
    expect(out).not.toContain("item");
    expect(out).not.toContain("items");
  });

  it("#1 a whitespace-only template is not a message; its rendered branches are", () => {
    const out = extracted(`<p>{\`\${c ? "Alpha copy" : "Beta copy"}\`}</p>`);
    expect(out).not.toContain("{expr0}");
    expect(out).toEqual(expect.arrayContaining(["Alpha copy", "Beta copy"]));
  });

  it("#2 next/image placeholder values are not copy", () => {
    const out = extracted(
      `<Image src="/a.png" alt="Hero image" placeholder="blur" />
      <img placeholder={c ? "empty" : "data:image/png;base64,AAAA"} />
      <input placeholder="Search docs" />`,
    );
    expect(out).not.toContain("blur");
    expect(out).not.toContain("empty");
    expect(out).toEqual(expect.arrayContaining(["Hero image", "Search docs"]));
  });

  it("#3 string concatenation that renders is extracted as ONE message (R10 / A3-1: no dropped spaces)", () => {
    const out = extracted(`<p>{"Page " + n + " of " + n}</p><img alt={"Photo of " + user.name} />`);
    expect(out).toEqual(expect.arrayContaining(["Page {n} of {n}", "Photo of {name}"]));
  });

  it("#3 concatenation into a non-copy attribute stays excluded", () => {
    expect(extracted(`<p className={"btn " + c}>Go now</p>`)).not.toContain("btn");
  });

  it("#4 xlink:title is copy", () => {
    expect(extracted(`<svg><use xlink:href="#home" xlink:title="Home icon" /></svg>`)).toEqual(["Home icon"]);
  });

  it("#6 an `as const` literal is not rewritten (t() as const would not type-check)", () => {
    expect(extracted(`<p>{"Const copy" as const}</p>`)).not.toContain("Const copy");
  });

  it("#7 JSX under a switch case is translated; only the case test is a comparison", () => {
    const src = `export function S({ s }: any) {
  switch (s) {
    case "loading": return <p title="Please wait">Loading your data</p>;
    default: return <p>All good</p>;
  }
}`;
    const out = extractStringsFromSource(src, "S.tsx", [], {}).strings.map((x) => x.original);
    expect(out).toEqual(expect.arrayContaining(["Please wait", "Loading your data", "All good"]));
    expect(out).not.toContain("loading");
  });
});

describe("attribute policy is configurable", () => {
  it("apply.includeAttributes adds a custom copy prop", () => {
    const src = `<Card blurb="A short summary" variant="outline" />`;
    expect(extracted(src)).not.toContain("A short summary");
    expect(extracted(src, { include: ["blurb"] })).toContain("A short summary");
    expect(extracted(src, { include: ["blurb"] })).not.toContain("outline");
  });

  it("apply.excludeAttributes removes a default copy attribute (exclude wins)", () => {
    const src = `<img alt="Decorative swirl" title="Swirl" />`;
    expect(extracted(src, { exclude: ["alt"] })).not.toContain("Decorative swirl");
    expect(extracted(src, { exclude: ["alt"], include: ["alt"] })).not.toContain("Decorative swirl");
    expect(extracted(src, { exclude: ["alt"] })).toContain("Swirl");
  });
});
