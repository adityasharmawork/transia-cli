import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync, writeFileSync, readFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Roadmap (SEO routing, "still queued"): interactive init asks whether the site
// needs per-language URLs, instead of leaving prefix mode to be discovered via
// `setup --seo`.

const answers = vi.hoisted(() => ({ seo: false as boolean, url: "", asked: [] as string[] }));
vi.mock("@inquirer/prompts", () => ({
  select: vi.fn(async (q: { message: string; default?: string }) => {
    answers.asked.push(q.message);
    return /format/.test(q.message) ? q.default : "gemini";
  }),
  input: vi.fn(async (q: { message: string; default?: string; validate?: (v: string) => true | string }) => {
    answers.asked.push(q.message);
    if (/Site URL/.test(q.message)) {
      expect(q.validate?.("not a url")).not.toBe(true);
      return answers.url;
    }
    return q.default ?? "es";
  }),
  confirm: vi.fn(async (q: { message: string }) => {
    answers.asked.push(q.message);
    return answers.seo;
  }),
  checkbox: vi.fn(async () => []),
}));
vi.mock("../../src/api/client", () => ({ createProject: vi.fn(async () => Promise.reject(new Error("offline"))) }));

import { initCommand } from "../../src/commands/init";

let dir: string;
let prevTTY: boolean | undefined;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "transia-init-seo-"));
  mkdirSync(join(dir, "app"));
  answers.seo = false;
  answers.url = "";
  answers.asked = [];
  prevTTY = process.stdin.isTTY;
  Object.defineProperty(process.stdin, "isTTY", { value: true, configurable: true });
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(process.stdout, "write").mockImplementation(() => true);
  vi.spyOn(process.stderr, "write").mockImplementation(() => true);
});
afterEach(() => {
  vi.restoreAllMocks();
  Object.defineProperty(process.stdin, "isTTY", { value: prevTTY, configurable: true });
  rmSync(dir, { recursive: true, force: true });
});

const config = () => JSON.parse(readFileSync(join(dir, "transia.config.json"), "utf-8"));
const nextApp = () => writeFileSync(join(dir, "package.json"), JSON.stringify({ dependencies: { next: "15.5.0" } }));

describe("init — SEO routing question", () => {
  it("a public Next.js site gets prefix routing and its site URL (no trailing slash)", async () => {
    nextApp();
    answers.seo = true;
    answers.url = "https://example.com/";
    await initCommand(dir);
    expect(config().routing).toBe("prefix");
    expect(config().siteUrl).toBe("https://example.com");
  });

  it("a site served under a sub-path keeps it (hreflang/sitemap URLs must point there)", async () => {
    nextApp();
    answers.seo = true;
    answers.url = "https://example.com/docs/?ref=x#top";
    await initCommand(dir);
    expect(config().siteUrl).toBe("https://example.com/docs");
  });

  it("answering no keeps cookie mode and asks no URL", async () => {
    nextApp();
    await initCommand(dir);
    expect(config().routing).toBe("cookie");
    expect(config().siteUrl).toBeUndefined();
    expect(answers.asked.some((m) => /Site URL/.test(m))).toBe(false);
  });

  it("an empty URL is fine (prefix mode without hreflang/sitemap)", async () => {
    nextApp();
    answers.seo = true;
    await initCommand(dir);
    expect(config().routing).toBe("prefix");
    expect(config().siteUrl).toBeUndefined();
  });

  it("not asked for a React (i18next) project", async () => {
    writeFileSync(join(dir, "package.json"), JSON.stringify({ dependencies: { react: "19.0.0" } }));
    await initCommand(dir);
    expect(answers.asked.some((m) => /search traffic/.test(m))).toBe(false);
  });
});
