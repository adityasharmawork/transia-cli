import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// R13a (audit cycle 3: C3-8, C3-14).

vi.mock("../../src/api/client", () => ({
  createProject: vi.fn(async () => ({ project: { _id: "p2", name: "app", publicKey: "pk_new", apiKey: "trn_proj_NEW" } })),
}));

import { initCommand } from "../../src/commands/init";
import { resetCommand } from "../../src/commands/reset";

let roots: string[] = [];
const mk = (p: string) => {
  const r = mkdtempSync(join(tmpdir(), `transia-r13a-${p}-`));
  roots.push(r);
  return r;
};
beforeEach(() => {
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(process.stdout, "write").mockImplementation(() => true);
  vi.spyOn(process.stderr, "write").mockImplementation(() => true);
});
afterEach(() => {
  vi.restoreAllMocks();
  for (const r of roots) rmSync(r, { recursive: true, force: true });
  roots = [];
});

describe("C3-8 — re-init writes the NEW project's key (the server returns it once)", () => {
  it("replaces a stale TRANSIA_PROJECT_API_KEY in .env.local, keeping other lines", async () => {
    const root = mk("init");
    writeFileSync(join(root, "package.json"), JSON.stringify({ dependencies: { next: "15.0.0" } }));
    mkdirSync(join(root, "app"));
    writeFileSync(join(root, ".env.local"), "GEMINI_API_KEY=keep-me\nTRANSIA_PROJECT_API_KEY=trn_proj_OLD\n");
    await initCommand(root, { yes: true });
    const env = readFileSync(join(root, ".env.local"), "utf8");
    expect(env).toContain("TRANSIA_PROJECT_API_KEY=trn_proj_NEW");
    expect(env).not.toContain("trn_proj_OLD");
    expect(env).toContain("GEMINI_API_KEY=keep-me");
    expect(JSON.parse(readFileSync(join(root, "transia.config.json"), "utf8")).projectId).toBe("p2");
  });
});

describe("C3-14 — reset --output never deletes through a symlinked locale folder", () => {
  it("an i18next locale dir symlinked outside the project is left alone", async () => {
    const root = mk("reset");
    const outside = mk("outside");
    writeFileSync(join(outside, "translation.json"), `{"precious":"data"}`);
    writeFileSync(
      join(root, "transia.config.json"),
      JSON.stringify({ version: 2, sourceLocale: "en", targetLocales: ["es"], provider: { name: "gemini" }, include: ["src/**/*.tsx"], output: { format: "i18next", path: "locales" } }),
    );
    mkdirSync(join(root, "locales", "en"), { recursive: true });
    writeFileSync(join(root, "locales", "en", "translation.json"), "{}");
    symlinkSync(outside, join(root, "locales", "es"), "dir");
    await resetCommand(root, { confirm: true, output: true });
    expect(existsSync(join(outside, "translation.json"))).toBe(true);
    expect(existsSync(join(root, "locales", "en", "translation.json"))).toBe(false);
  });
});
