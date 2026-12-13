import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { referencedKeysInText, scanReferencedKeys } from "../../src/parser/referenced-keys";

// R2a re-review: --prune must keep every key still referenced ANYWHERE in the
// project's code, however it is referenced, and even outside `include`.

describe("referencedKeysInText — any quoted generated-key token counts", () => {
  it("finds keys in arrays, ternaries, templates, optional calls, objects and JSX attributes", () => {
    const src = `
      const NAV = ["home_page_a1b2c3", 'about_us_d4e5f6'];
      t(open ? "close_panel_aaaaaa" : "open_panel_bbbbbb");
      t(\`pricing_plans_cccccc\`);
      t?.("optional_call_dddddd");
      const LABELS = { save: "save_changes_eeeeee" };
      <Trans i18nKey="welcome_banner_ffffff" />;
      t("0123456789abcdef");
    `;
    expect([...referencedKeysInText(src)].sort()).toEqual(
      [
        "0123456789abcdef",
        "about_us_d4e5f6",
        "close_panel_aaaaaa",
        "home_page_a1b2c3",
        "open_panel_bbbbbb",
        "optional_call_dddddd",
        "pricing_plans_cccccc",
        "save_changes_eeeeee",
        "welcome_banner_ffffff",
      ].sort(),
    );
  });

  it("ignores tokens that aren't key-shaped", () => {
    expect([...referencedKeysInText(`t("Hello world"); x("v1"); y("not_hex_zzzzzz")`)]).toEqual([]);
  });
});

describe("scanReferencedKeys — the whole project, not just include", () => {
  let root: string;
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "transia-refs-"));
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  it("scans .ts hooks / server actions and skips node_modules, .next and backups", async () => {
    mkdirSync(join(root, "src", "hooks"), { recursive: true });
    writeFileSync(join(root, "src", "hooks", "labels.ts"), `export const k = () => t("moved_to_hook_123abc");`);
    mkdirSync(join(root, "app"), { recursive: true });
    writeFileSync(join(root, "app", "actions.mjs"), `t("server_action_456def")`);
    for (const ignored of ["node_modules/pkg", ".next/server", ".transia-backup/apply/x"]) {
      mkdirSync(join(root, ignored), { recursive: true });
      writeFileSync(join(root, ignored, "a.js"), `t("ignored_key_789abc")`);
    }
    const keys = await scanReferencedKeys(root);
    expect(keys.has("moved_to_hook_123abc")).toBe(true);
    expect(keys.has("server_action_456def")).toBe(true);
    expect(keys.has("ignored_key_789abc")).toBe(false);
  });
});

describe("R11 follow-up — build output folders are never scanned for key references", () => {
  it("ignores .vercel / .turbo / storybook-static / .open-next / public", async () => {
    const { mkdtempSync, mkdirSync, writeFileSync, rmSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const root = mkdtempSync(join(tmpdir(), "transia-refs-"));
    try {
      for (const d of [".vercel/output", ".turbo", "storybook-static", ".open-next", "public"]) {
        mkdirSync(join(root, d), { recursive: true });
        writeFileSync(join(root, d, "x.js"), `t("old_key_abcdef")`);
      }
      expect([...(await scanReferencedKeys(root))]).toEqual([]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("a key mentioned only in a comment is not a reference (backlog: dead keys revived)", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "transia-refs-comments-"));
    mkdirSync(join(dir, "src"), { recursive: true });
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it("commented-out code and doc comments don't keep a key alive; real uses do", async () => {
    writeFileSync(
      join(dir, "src/A.tsx"),
      [
        `// return <p>{t("old_banner_aaaaaa")}</p>;`,
        `/* t("old_footer_bbbbbb") */`,
        `/** @see "old_docs_cccccc" */`,
        `export const A = () => <p>{t("live_title_dddddd")}</p>;`,
        `const url = "https://example.com"; // t("old_link_eeeeee")`,
        `const re = /\\/\\//; t("after_regex_ffffff");`,
        `{/* <span>{t("old_jsx_comment_111111")}</span> */}`,
      ].join("\n"),
    );
    writeFileSync(join(dir, "src/b.ts"), `const s = "// not a comment"; export const K = "in_string_222222"; // "gone_333333"\n`);
    const keys = await scanReferencedKeys(dir);
    expect([...keys].sort()).toEqual(["after_regex_ffffff", "in_string_222222", "live_title_dddddd"]);
  });

  it("a file that doesn't parse keeps every key-shaped token (the safe direction for --prune)", async () => {
    writeFileSync(join(dir, "src/Broken.tsx"), `export function B( {\n  // t("maybe_live_444444")\n`);
    expect([...(await scanReferencedKeys(dir))]).toEqual(["maybe_live_444444"]);
  });
});
