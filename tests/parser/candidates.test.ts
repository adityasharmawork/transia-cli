import { describe, it, expect } from "vitest";
import { recordCandidates, type Candidate } from "../../src/parser/candidates";

const find = (cands: Candidate[], sanitized: string) =>
  cands.find((c) => c.sanitized === sanitized);

describe("recordCandidates", () => {
  it("records JSX text with byte offsets that slice to the trimmed text", () => {
    const src = `function A() { return <p>  Hello world  </p>; }`;
    const cands = recordCandidates(src, "A.tsx");
    const c = find(cands, "Hello world");
    expect(c).toBeDefined();
    expect(c!.role).toBe("jsx-text");
    expect(src.slice(c!.start, c!.end)).toBe("Hello world");
    expect(c!.componentPath).not.toBe("");
  });

  it("records a JSX attribute candidate carrying its attribute name", () => {
    const src = `function A() { return <img alt="Company logo" />; }`;
    const cands = recordCandidates(src, "A.tsx");
    const c = find(cands, "Company logo");
    expect(c).toBeDefined();
    expect(c!.role).toBe("jsx-attr");
    expect(c!.attribute).toBe("alt");
  });

  // E2-4 render positions: a comparison operand / call argument is never rendered,
  // so it is not even recorded (previously recorded + rejected by the classifier).
  it("does not record a literal compared with ===, but records the rendered sibling copy", () => {
    const src = `function A(){ return <div>{status === "active" ? "On" : "Off"}</div>; }`;
    const cands = recordCandidates(src, "A.tsx");
    expect(find(cands, "active")).toBeUndefined();
    expect(find(cands, "On")?.insideComparison).toBe(false);
  });

  it("does not record a string passed to a call such as cn()", () => {
    const src = `function A(){ return <div>{cn("Save now")}</div>; }`;
    const cands = recordCandidates(src, "A.tsx");
    expect(find(cands, "Save now")).toBeUndefined();
  });

  it("records template interpolation expression offsets", () => {
    const src = "function A(){ const name='x'; return <p>{`Hi ${name}!`}</p>; }";
    const cands = recordCandidates(src, "A.tsx");
    const c = find(cands, "Hi {name}!");
    expect(c).toBeDefined();
    expect(c!.role).toBe("template");
    expect(c!.interpolations?.[0].name).toBe("name");
    expect(src.slice(c!.interpolations![0].exprStart, c!.interpolations![0].exprEnd)).toBe("name");
  });
});

describe("recordCandidates — per-string transia-context comments", () => {
  it("applies the nearest preceding transia-context comment, not just the first", () => {
    const src = `function A(){
      return (<div>
        {/* transia-context: hero section */}
        <h1>Welcome</h1>
        {/* transia-context: footer section */}
        <p>Goodbye</p>
      </div>);
    }`;
    const cands = recordCandidates(src, "A.tsx");
    expect(find(cands, "Welcome")?.context).toBe("hero section");
    expect(find(cands, "Goodbye")?.context).toBe("footer section");
  });

  it("still applies a single top-of-file comment to every string (back-compat)", () => {
    const src = `// transia-context: marketing page
      function A(){ return (<div><p>One</p><p>Two</p></div>); }`;
    const cands = recordCandidates(src, "A.tsx");
    expect(find(cands, "One")?.context).toBe("marketing page");
    expect(find(cands, "Two")?.context).toBe("marketing page");
  });

  it("leaves context null for strings before any comment", () => {
    const src = `function A(){ return (<div>
      <p>Early</p>
      {/* transia-context: later */}
      <p>Late</p>
    </div>); }`;
    const cands = recordCandidates(src, "A.tsx");
    expect(find(cands, "Early")?.context).toBeNull();
    expect(find(cands, "Late")?.context).toBe("later");
  });

  it("does not apply a comment that sits to the right of a string on the same line", () => {
    const src = `function A(){ return (<div>
      <h1>Title</h1>{/* transia-context: footer */}
      <p>Body</p>
    </div>); }`;
    const cands = recordCandidates(src, "A.tsx");
    expect(find(cands, "Title")?.context).toBeNull();
    expect(find(cands, "Body")?.context).toBe("footer");
  });
});

describe("recordCandidates — auto role/attribute context", () => {
  const ac = (src: string, s: string) =>
    find(recordCandidates(src, "A.tsx"), s)?.autoContext;

  it("labels button text as a button label", () => {
    expect(ac(`function A(){ return <button>Submit order</button>; }`, "Submit order")).toBe(
      "button label",
    );
  });

  it("labels image alt text", () => {
    expect(ac(`function A(){ return <img alt="Team photo" />; }`, "Team photo")).toBe(
      "image alt text",
    );
  });

  it("labels any heading h1-h6 as a heading", () => {
    expect(ac(`function A(){ return <h2>Our mission</h2>; }`, "Our mission")).toBe("heading");
  });

  it("labels aria-label as a screen-reader accessibility label", () => {
    expect(
      ac(`function A(){ return <button aria-label="Close the dialog">Dismiss</button>; }`, "Close the dialog"),
    ).toMatch(/accessibility/i);
  });

  it("records the nearest enclosing element name", () => {
    const c = find(
      recordCandidates(`function A(){ return <a href="/x">Learn more</a>; }`, "A.tsx"),
      "Learn more",
    );
    expect(c?.elementName).toBe("a");
    expect(c?.autoContext).toBe("link text");
  });

  it("gives no auto context for generic body text or custom components", () => {
    expect(ac(`function A(){ return <p>Just a paragraph here</p>; }`, "Just a paragraph here")).toBeUndefined();
    expect(ac(`function A(){ return <Card>Custom body text here</Card>; }`, "Custom body text here")).toBeUndefined();
  });
});

describe("recordCandidates — compound interpolation (F5)", () => {
  it("joins text + {expr} + text siblings into one ICU message", () => {
    const src = `function A(){ const userName='x'; return <p>Welcome back, {userName}!</p>; }`;
    const cands = recordCandidates(src, "A.tsx");
    const c = find(cands, "Welcome back, {userName}!");
    expect(c).toBeDefined();
    expect(c!.role).toBe("jsx-compound");
    expect(c!.interpolations?.map((i) => i.name)).toEqual(["userName"]);
    expect(src.slice(c!.interpolations![0].exprStart, c!.interpolations![0].exprEnd)).toBe(
      "userName",
    );
    expect(src.slice(c!.start, c!.end)).toBe("Welcome back, {userName}!");
    // must NOT also emit the truncated fragment
    expect(find(cands, "Welcome back,")).toBeUndefined();
  });

  it("handles an interpolation in the middle of the sentence", () => {
    const src = `function A(){ const count=3; return <p>You have {count} new messages</p>; }`;
    const c = find(recordCandidates(src, "A.tsx"), "You have {count} new messages");
    expect(c).toBeDefined();
    expect(c!.role).toBe("jsx-compound");
    expect(c!.interpolations?.[0].name).toBe("count");
  });

  it("uses the member-expression property as the placeholder name, value slices to the full expr", () => {
    const src = `function A(){ return <p>Hi {user.firstName}</p>; }`;
    const c = find(recordCandidates(src, "A.tsx"), "Hi {firstName}");
    expect(c).toBeDefined();
    expect(c!.role).toBe("jsx-compound");
    expect(c!.interpolations?.[0].name).toBe("firstName");
    expect(src.slice(c!.interpolations![0].exprStart, c!.interpolations![0].exprEnd)).toBe(
      "user.firstName",
    );
  });

  it("does NOT form a compound when a nested element is present (F4 joins it as a rich run)", () => {
    const src = `function A(){ const x=1; return <p>Agree to <a href="/t">Terms</a> {x}</p>; }`;
    const cands = recordCandidates(src, "A.tsx");
    expect(cands.find((c) => c.role === "jsx-compound")).toBeUndefined();
    // F4: a nested element turns this into ONE rich-text message, not fragments.
    const rich = cands.find((c) => c.role === "jsx-rich");
    expect(rich).toBeDefined();
    expect(rich!.sanitized).toBe("Agree to <a>Terms</a> {x}");
  });

  it("keeps a single-space separator between interpolations as ONE space (React parity)", () => {
    const src = `function A(){ const first='f',last='l'; return <p>Hello {first} {last}</p>; }`;
    const c = find(recordCandidates(src, "A.tsx"), "Hello {first} {last}");
    expect(c).toBeDefined();
    expect(c!.role).toBe("jsx-compound");
    // not "Hello {first}  {last}" (two spaces) — the whitespace-only text node
    // between the two interpolations renders as exactly one space, like the browser.
    expect(c!.sanitized).toBe("Hello {first} {last}");
  });

  it("does NOT form a compound when an expression may render markup — falls back", () => {
    const src = `function A(){ const x=1; return <p>Total {render(x)}</p>; }`;
    const cands = recordCandidates(src, "A.tsx");
    expect(cands.find((c) => c.role === "jsx-compound")).toBeUndefined();
    expect(find(cands, "Total")).toBeDefined();
  });

  it("E2-2: a formatting call is a value placeholder", () => {
    const src = `function A(){ const x=1; return <p>Total {format(x)}</p>; }`;
    const c = recordCandidates(src, "A.tsx").find((c) => c.role === "jsx-compound");
    expect(c?.sanitized).toBe("Total {x}");
  });

  it("assembles a multi-line interpolated sentence and leaves surrounding indentation outside the span", () => {
    const src = [
      "function A(){ const userName='x'; return (",
      "  <p>",
      "    Welcome back, {userName}!",
      "  </p>",
      "); }",
    ].join("\n");
    const c = find(recordCandidates(src, "A.tsx"), "Welcome back, {userName}!");
    expect(c).toBeDefined();
    expect(c!.role).toBe("jsx-compound");
    expect(src.slice(c!.start, c!.end)).toBe("Welcome back, {userName}!");
  });

  it("handles an interpolation at the start of the message", () => {
    const c = find(
      recordCandidates(`function A(){ const count=3; return <p>{count} items left</p>; }`, "A.tsx"),
      "{count} items left",
    );
    expect(c).toBeDefined();
    expect(c!.role).toBe("jsx-compound");
  });

  it("keeps the element role hint for a compound message (button label)", () => {
    const c = find(
      recordCandidates(`function A(){ const label='x'; return <button>Save {label}</button>; }`, "A.tsx"),
      "Save {label}",
    );
    expect(c?.autoContext).toBe("button label");
  });

  it("disambiguates two DIFFERENT expressions that share a leaf name", () => {
    const src = `function A(){ const sender={name:'a'},receiver={name:'b'}; return <p>From {sender.name} to {receiver.name}</p>; }`;
    const c = find(recordCandidates(src, "A.tsx"), "From {name} to {name2}");
    expect(c).toBeDefined();
    expect(c!.role).toBe("jsx-compound");
    expect(c!.interpolations?.map((i) => i.name)).toEqual(["name", "name2"]);
    const [i0, i1] = c!.interpolations!;
    expect(src.slice(i0.exprStart, i0.exprEnd)).toBe("sender.name");
    expect(src.slice(i1.exprStart, i1.exprEnd)).toBe("receiver.name");
  });

  it("shares ONE placeholder when the same expression text repeats", () => {
    const src = `function A(){ const name='x'; return <p>{name} and {name} again</p>; }`;
    const c = find(recordCandidates(src, "A.tsx"), "{name} and {name} again");
    expect(c).toBeDefined();
    expect(c!.interpolations?.map((i) => i.name)).toEqual(["name"]);
  });

  it("drops newline-only whitespace at an interpolation boundary (matches React rendering)", () => {
    const src = [
      "function A(){ const count=3; return (",
      "  <p>",
      "    You have",
      "    {count}",
      "    new messages",
      "  </p>",
      "); }",
    ].join("\n");
    const c = find(recordCandidates(src, "A.tsx"), "You have{count}new messages");
    expect(c).toBeDefined();
    expect(c!.role).toBe("jsx-compound");
  });
});

describe("recordCandidates — rich text with markup (F4)", () => {
  it("joins text + inline elements into one jsx-rich message with tag placeholders", () => {
    const src = `function A(){ return <p>By continuing you agree to our <a href="/terms">Terms</a> and <a href="/privacy">Privacy</a>.</p>; }`;
    const cands = recordCandidates(src, "A.tsx");
    const c = cands.find((x) => x.role === "jsx-rich");
    expect(c).toBeDefined();
    expect(c!.sanitized).toBe(
      "By continuing you agree to our <a>Terms</a> and <a2>Privacy</a2>.",
    );
    expect(c!.richTags?.map((t) => t.name)).toEqual(["a", "a2"]);
    // the closing-tag element name is the real tag, not the disambiguated placeholder
    expect(c!.richTags?.map((t) => t.elementName)).toEqual(["a", "a"]);
    const [t0, t1] = c!.richTags!;
    expect(src.slice(t0.openStart, t0.openEnd)).toBe(`<a href="/terms">`);
    expect(src.slice(t1.openStart, t1.openEnd)).toBe(`<a href="/privacy">`);
    // the whole sentence (between the <p> tags) is overwritten as one span
    expect(src.slice(c!.start, c!.end)).toBe(
      `By continuing you agree to our <a href="/terms">Terms</a> and <a href="/privacy">Privacy</a>.`,
    );
    // the inner link text is NOT also recorded as its own candidate
    expect(find(cands, "Terms")).toBeUndefined();
    expect(find(cands, "Privacy")).toBeUndefined();
    expect(find(cands, "and")).toBeUndefined();
  });

  it("handles a single inline emphasis element mid-sentence", () => {
    const src = `function A(){ return <p>This is <strong>very</strong> important</p>; }`;
    const c = find(recordCandidates(src, "A.tsx"), "This is <strong>very</strong> important");
    expect(c).toBeDefined();
    expect(c!.role).toBe("jsx-rich");
    expect(c!.richTags?.map((t) => t.name)).toEqual(["strong"]);
  });

  it("mixes simple interpolations and inline elements in one message", () => {
    const src = `function A(){ const name='x'; return <p>Hi {name}, see our <a href="/t">Terms</a></p>; }`;
    const c = find(recordCandidates(src, "A.tsx"), "Hi {name}, see our <a>Terms</a>");
    expect(c).toBeDefined();
    expect(c!.role).toBe("jsx-rich");
    expect(c!.interpolations?.map((i) => i.name)).toEqual(["name"]);
    expect(c!.richTags?.map((t) => t.name)).toEqual(["a"]);
  });

  it("disambiguates a tag name that would collide with an interpolation name", () => {
    // interpolation {a} claims "a"; the <a> element must take the next free name
    const src = `function A(){ const a=1; return <p>Score {a} is <a href="/x">here</a></p>; }`;
    const c = recordCandidates(src, "A.tsx").find((x) => x.role === "jsx-rich");
    expect(c).toBeDefined();
    expect(c!.interpolations?.map((i) => i.name)).toEqual(["a"]);
    expect(c!.richTags?.map((t) => t.name)).toEqual(["a2"]);
    expect(c!.sanitized).toBe("Score {a} is <a2>here</a2>");
  });

  it("E2-2: a <br/> inside a sentence is a void rich tag (one message)", () => {
    const src = `function A(){ return <p>Line one<br/>line two</p>; }`;
    const rich = recordCandidates(src, "A.tsx").find((x) => x.role === "jsx-rich");
    expect(rich?.sanitized).toBe("Line one<br></br>line two");
    expect(rich?.richTags?.[0]).toMatchObject({ name: "br", voidTag: true });
  });

  it("BAILS on a self-closing COMPONENT inside a sentence (may render anything)", () => {
    const src = `function A(){ return <p>Click <Icon/> to continue</p>; }`;
    const cands = recordCandidates(src, "A.tsx");
    expect(cands.find((x) => x.role === "jsx-rich")).toBeUndefined();
  });

  it("BAILS when an inline element has nested elements (deeper nesting)", () => {
    const src = `function A(){ return <p>Agree to the <a href="/t"><b>Terms</b></a> now</p>; }`;
    const cands = recordCandidates(src, "A.tsx");
    expect(cands.find((x) => x.role === "jsx-rich")).toBeUndefined();
  });

  it("E2-2: an inline element wrapping a value stays in the sentence", () => {
    const src = `function A(){ const u='x'; return <p>Hi <a href="/t">{u}</a> there</p>; }`;
    const rich = recordCandidates(src, "A.tsx").find((x) => x.role === "jsx-rich");
    expect(rich?.sanitized).toBe("Hi <a>{u}</a> there");
  });

  it("BAILS when an inline element contains an expression that may render markup", () => {
    const src = `function A(){ return <p>Hi <a href="/t">{render()}</a> there</p>; }`;
    const cands = recordCandidates(src, "A.tsx");
    expect(cands.find((x) => x.role === "jsx-rich")).toBeUndefined();
  });

  it("does NOT form a rich run without direct text (a block wrapper recurses)", () => {
    const src = `function A(){ return <div><a href="/x">Learn more</a></div>; }`;
    const cands = recordCandidates(src, "A.tsx");
    expect(cands.find((x) => x.role === "jsx-rich")).toBeUndefined();
    const inner = find(cands, "Learn more");
    expect(inner).toBeDefined();
    expect(inner!.role).toBe("jsx-text");
  });

  it("treats a component tag (e.g. Next.js <Link>) as a rich tag — idiomatic next-intl", () => {
    const src = `function A(){ return <p>Read the <Link href="/t">guide</Link> first</p>; }`;
    const c = find(recordCandidates(src, "A.tsx"), "Read the <Link>guide</Link> first");
    expect(c).toBeDefined();
    expect(c!.role).toBe("jsx-rich");
    expect(c!.richTags?.map((t) => t.name)).toEqual(["Link"]);
    expect(c!.richTags?.[0].elementName).toBe("Link");
  });

  it("does NOT form a rich run when richText is disabled (i18next fallback)", () => {
    const src = `function A(){ return <p>Agree to our <a href="/terms">Terms</a> please</p>; }`;
    const cands = recordCandidates(src, "A.tsx", { richText: false });
    expect(cands.find((x) => x.role === "jsx-rich")).toBeUndefined();
    // falls back to per-node extraction — the inner pieces are recorded separately
    expect(find(cands, "Terms")).toBeDefined();
    expect(find(cands, "Agree to our")).toBeDefined();
  });

  it("still forms a rich run when richText is enabled explicitly", () => {
    const src = `function A(){ return <p>Agree to our <a href="/terms">Terms</a> please</p>; }`;
    const cands = recordCandidates(src, "A.tsx", { richText: true });
    expect(cands.find((x) => x.role === "jsx-rich")).toBeDefined();
  });

  it("drops a newline-only boundary between prose and an inline element (React parity)", () => {
    // `our\n<a>` renders with NO space in React; the message must match.
    const src = [
      "function A(){ return (",
      "  <p>",
      "    agree to our",
      `    <a href="/t">Terms</a>`,
      "  </p>",
      "); }",
    ].join("\n");
    const c = recordCandidates(src, "A.tsx").find((x) => x.role === "jsx-rich");
    expect(c).toBeDefined();
    expect(c!.sanitized).toBe("agree to our<a>Terms</a>");
  });
});

describe("recordCandidates — ICU pluralization (F7)", () => {
  // Exact-1 uses the `=1` selector (NOT the `one` keyword): `=== 1` means exactly 1
  // in every locale, whereas CLDR `one` also matches 21/31/… in Russian etc.
  const PLURAL_MSG = "{count, plural, =1 {1 item} other {# items}}";

  it("converts a `count === 1 ? singular : plural` ternary into one ICU plural message", () => {
    const src = `function A(){ const count=3; return <p>{count === 1 ? "1 item" : \`\${count} items\`}</p>; }`;
    const cands = recordCandidates(src, "A.tsx");
    const c = find(cands, PLURAL_MSG);
    expect(c).toBeDefined();
    expect(c!.role).toBe("plural");
    expect(c!.interpolations?.[0].name).toBe("count");
    expect(src.slice(c!.interpolations![0].exprStart, c!.interpolations![0].exprEnd)).toBe("count");
    expect(src.slice(c!.start, c!.end)).toBe('count === 1 ? "1 item" : `${count} items`');
    // the two branches are NOT also recorded as separate strings
    expect(cands.find((x) => x.role === "conditional")).toBeUndefined();
    expect(find(cands, "1 item")).toBeUndefined();
  });

  it("maps branches correctly for the `!== 1` form", () => {
    const src = `function A(){ const count=3; return <p>{count !== 1 ? \`\${count} items\` : "1 item"}</p>; }`;
    const c = find(recordCandidates(src, "A.tsx"), PLURAL_MSG);
    expect(c).toBeDefined();
    expect(c!.role).toBe("plural");
  });

  it("handles a member-expression count (value slices to the full expr, generic name)", () => {
    const src = `function A(){ const items=[]; return <p>{items.length === 1 ? "1 item" : \`\${items.length} items\`}</p>; }`;
    const c = find(recordCandidates(src, "A.tsx"), PLURAL_MSG);
    expect(c).toBeDefined();
    expect(c!.interpolations?.[0].name).toBe("count");
    expect(src.slice(c!.interpolations![0].exprStart, c!.interpolations![0].exprEnd)).toBe(
      "items.length",
    );
  });

  it("handles the `1 === count` operand order", () => {
    const src = `function A(){ const count=3; return <p>{1 === count ? "1 item" : \`\${count} items\`}</p>; }`;
    const c = find(recordCandidates(src, "A.tsx"), PLURAL_MSG);
    expect(c?.role).toBe("plural");
  });

  it("BAILS on a non-plural ternary with no count interpolation (falls back to conditional)", () => {
    const src = `function A(){ const rank=1; return <p>{rank === 1 ? "Winner" : "Runner-up"}</p>; }`;
    const cands = recordCandidates(src, "A.tsx");
    expect(cands.find((x) => x.role === "plural")).toBeUndefined();
    expect(find(cands, "Winner")).toBeDefined();
    expect(find(cands, "Runner-up")).toBeDefined();
  });

  it("BAILS when a branch interpolates something other than the count", () => {
    const src = `function A(){ const count=3,type='x'; return <p>{count === 1 ? "1 item" : \`\${count} \${type} items\`}</p>; }`;
    const cands = recordCandidates(src, "A.tsx");
    expect(cands.find((x) => x.role === "plural")).toBeUndefined();
  });

  it("does NOT form a plural when plural is disabled (i18next fallback)", () => {
    const src = `function A(){ const count=3; return <p>{count === 1 ? "1 item" : \`\${count} items\`}</p>; }`;
    const cands = recordCandidates(src, "A.tsx", { plural: false });
    expect(cands.find((x) => x.role === "plural")).toBeUndefined();
    // branches fall back to per-node extraction
    expect(find(cands, "1 item")).toBeDefined();
  });

  it("uses `=1` so a value-1 special case stays exact-1 in every locale (not CLDR one)", () => {
    // `one` would also match 21/31/… in Russian; `=1` means exactly 1 everywhere.
    const src = `function A(){ const page=2; return <p>{page === 1 ? "First page" : \`Page \${page}\`}</p>; }`;
    const c = find(recordCandidates(src, "A.tsx"), "{page, plural, =1 {First page} other {Page #}}");
    expect(c).toBeDefined();
    expect(c!.role).toBe("plural");
    expect(c!.interpolations?.[0].name).toBe("page");
  });

  it("ICU-escapes a literal # in branch text so it is not read as the count", () => {
    const src = `function A(){ const count=3; return <p>{count === 1 ? "1 #tag" : \`\${count} #tags\`}</p>; }`;
    const c = find(
      recordCandidates(src, "A.tsx"),
      "{count, plural, =1 {1 '#'tag} other {# '#'tags}}",
    );
    expect(c).toBeDefined();
    expect(c!.role).toBe("plural");
  });

  it("BAILS on loose equality (spec: strict === / !== only)", () => {
    const src = `function A(){ const count=3; return <p>{count == 1 ? "1 item" : \`\${count} items\`}</p>; }`;
    const cands = recordCandidates(src, "A.tsx");
    expect(cands.find((x) => x.role === "plural")).toBeUndefined();
  });
});

describe("R9 / A3-6 — redaction text never becomes shipped copy", () => {
  it("a string that contained a secret-looking token is not recorded", () => {
    const src = `export function F() { return <input placeholder="sk-xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx" aria-label="Paste your Bearer abcdefghijklmnopqrstuvwxyz123456 token" />; }`;
    const out = recordCandidates(src, "F.tsx").map((c) => c.sanitized);
    expect(out.some((m) => /REDACTED/.test(m))).toBe(false);
  });
});

describe("R9 review — secret pattern boundaries", () => {
  it("'sk-' inside a word isn't a secret (copy kept)", () => {
    const src = `export function F() { return <p>Multitask-internationalization made simple</p>; }`;
    expect(recordCandidates(src, "F.tsx").map((c) => c.sanitized)).toEqual(["Multitask-internationalization made simple"]);
  });
});

describe("R9 security review — no redaction bypass via a word-char prefix", () => {
  it("a key glued to '_' or a digit is still caught (only a LETTER before 'sk-' exempts it)", async () => {
    const { sanitizeForPrompt } = await import("../../src/parser/sanitizer");
    for (const s of ["token_sk-abcdefghijklmnopqrstuvwx1234", "id1sk-abcdefghijklmnopqrstuvwx1234", "x_sk-ant-abcdefghijklmnopqrstuvwx"]) {
      expect(sanitizeForPrompt(s).hadSecrets, s).toBe(true);
    }
    expect(sanitizeForPrompt("Multitask-internationalization made simple").hadSecrets).toBe(false);
  });
});
