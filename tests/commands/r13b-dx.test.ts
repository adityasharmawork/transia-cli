import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// R13b — developer experience (audit cycle 3: C3-9, C3-12/E3-3, C3-16).

vi.mock("../../src/state/credentials", () => ({ loadCredentials: vi.fn() }));
vi.mock("../../src/api/client", () => ({ verifyAuth: vi.fn(), createProject: vi.fn(), logUsage: vi.fn() }));
vi.mock("../../src/commands/init", () => ({ initCommand: vi.fn() }));
vi.mock("../../src/commands/translate", () => ({ translateCommand: vi.fn() }));
vi.mock("../../src/commands/login", () => ({ loginCommand: vi.fn() }));
vi.mock("../../src/commands/setup", () => ({ setupCommand: vi.fn() }));
vi.mock("../../src/commands/widget", () => ({ widgetCommand: vi.fn() }));
vi.mock("../../src/commands/apply", () => ({ applyCommand: vi.fn() }));
vi.mock("@inquirer/prompts", () => ({
  select: vi.fn(async () => "exit"),
  confirm: vi.fn(async () => true),
  input: vi.fn(async () => ""),
  checkbox: vi.fn(async () => []),
}));

import { smartCommand } from "../../src/commands/smart";
import { statusCommand } from "../../src/commands/status";
import { computeCoverage } from "../../src/translate/live";
import { loadConfig } from "../../src/state/manager";
import { loadCredentials } from "../../src/state/credentials";
import { verifyAuth, createProject } from "../../src/api/client";
import { translateCommand } from "../../src/commands/translate";
import { setupCommand } from "../../src/commands/setup";
import { generateKey, hashString } from "../../src/utils/crypto";
import { TransiaError, ExitCode } from "../../src/utils/errors";

/** Run with stdin as a real terminal (registration only happens there). */
async function atTty<T>(fn: () => Promise<T>): Promise<T> {
  const prev = process.stdin.isTTY;
  Object.defineProperty(process.stdin, "isTTY", { value: true, configurable: true });
  try {
    return await fn();
  } finally {
    Object.defineProperty(process.stdin, "isTTY", { value: prev, configurable: true });
  }
}

const key = (s: string) => generateKey(s, hashString(s));
const CREDS = { authToken: "tok", email: "u@example.test", apiUrl: "https://transia.dev" };

const WELCOME = "Welcome home";
const READY = "Your dashboard is ready";
const APPLIED = "Get started today";
const REMOVED = "Old promo banner";

let project: string;
let home: string;
let prevHome: string | undefined;
let out: string[];

function write(rel: string, content: string) {
  const p = join(project, rel);
  mkdirSync(join(p, ".."), { recursive: true });
  writeFileSync(p, content);
}

/** A next-intl project: two strings still in JSX, one applied (t("key")), one removed from source. */
function fixture(opts: { projectId?: string | null; frMissing?: string[]; withState?: boolean } = {}) {
  const { projectId = "proj_1", frMissing = [], withState = false } = opts;
  write(
    "transia.config.json",
    JSON.stringify({
      version: 1,
      sourceLocale: "en",
      targetLocales: ["es", "fr"],
      provider: { name: "gemini" },
      include: ["src/**/*.tsx"],
      exclude: [],
      output: { format: "next-intl", path: "messages" },
      ...(projectId ? { projectId } : {}),
    }),
  );
  write("package.json", JSON.stringify({ dependencies: { next: "15.5.0", "next-intl": "4.0.0" } }));
  write(
    "src/app/page.tsx",
    `export default function Page() {\n  return (\n    <main>\n      <h1>${WELCOME}</h1>\n      <p>${READY}</p>\n    </main>\n  );\n}\n`,
  );
  write(
    "src/components/Cta.tsx",
    `import { useTranslations } from "next-intl";\nexport function Cta() {\n  const t = useTranslations();\n  return <button>{t("${key(APPLIED)}")}</button>;\n}\n`,
  );
  write("src/components/TransiaLanguageSwitcher.tsx", "export function TransiaLanguageSwitcher() { return null; }\n");
  const all = [WELCOME, READY, APPLIED, REMOVED];
  const cat = (fn: (s: string) => string, skip: string[] = []) =>
    JSON.stringify(Object.fromEntries(all.filter((s) => !skip.includes(s)).map((s) => [key(s), fn(s)])), null, 2);
  write("messages/en.json", cat((s) => s));
  write("messages/es.json", cat((s) => `ES ${s}`));
  // fr was added later: the removed string was never translated into it.
  write("messages/fr.json", cat((s) => `FR ${s}`, [REMOVED, ...frMissing]));
  if (withState) {
    const now = new Date().toISOString();
    const strings: Record<string, unknown> = {};
    for (const s of all) {
      const fr = s === REMOVED || frMissing.includes(s) ? null : { value: `FR ${s}`, translatedAt: now, provider: "gemini" };
      strings[hashString(s)] = {
        original: s,
        context: null,
        sources: ["src/app/page.tsx:1"],
        translations: { es: { value: `ES ${s}`, translatedAt: now, provider: "gemini" }, fr },
      };
    }
    write(".transia-state.json", JSON.stringify({ version: 2, lastRun: now, strings }));
  }
}

beforeEach(() => {
  vi.clearAllMocks();
  out = [];
  vi.spyOn(console, "log").mockImplementation((...a: unknown[]) => void out.push(a.join(" ")));
  vi.spyOn(process.stdout, "write").mockImplementation((c: any) => (out.push(String(c)), true));
  vi.spyOn(process.stderr, "write").mockImplementation((c: any) => (out.push(String(c)), true));
  prevHome = process.env.HOME;
  home = mkdtempSync(join(tmpdir(), "transia-r13b-home-"));
  project = mkdtempSync(join(tmpdir(), "transia-r13b-proj-"));
  process.env.HOME = home;
  delete process.env.TRANSIA_TOKEN;
  vi.mocked(loadCredentials).mockReturnValue(CREDS);
  vi.mocked(verifyAuth).mockResolvedValue({ valid: true, email: CREDS.email });
});
afterEach(() => {
  vi.restoreAllMocks();
  if (prevHome === undefined) delete process.env.HOME;
  else process.env.HOME = prevHome;
  rmSync(home, { recursive: true, force: true });
  rmSync(project, { recursive: true, force: true });
});

describe("coverage is measured over the strings the code still uses (C3-9 / C3-16)", () => {
  it("counts extracted + applied strings, read from the committed catalogs — no state needed", async () => {
    fixture({ frMissing: [READY] });
    const cov = await computeCoverage(project, loadConfig(project));
    expect(cov.total).toBe(3);
    expect(cov.locales).toEqual([
      { locale: "es", translated: 3, missing: 0 },
      { locale: "fr", translated: 2, missing: 1 },
    ]);
  });

  it("a string removed from the code doesn't count against coverage; it's reported as unused", async () => {
    fixture();
    const cov = await computeCoverage(project, loadConfig(project));
    expect(cov.locales.find((l) => l.locale === "fr")).toEqual({ locale: "fr", translated: 3, missing: 0 });
    expect(cov.unused).toBe(1);
  });
});

describe("status (C3-16)", () => {
  it("on a fresh clone (catalogs committed, no state) shows real coverage, not 'No translations found'", async () => {
    fixture({ frMissing: [READY] });
    expect(existsSync(join(project, ".transia-state.json"))).toBe(false);
    await statusCommand(project);
    const text = out.join("\n");
    expect(text).not.toMatch(/No translations found/);
    expect(text).toMatch(/\|\s*es\s*\|\s*3\s*\|\s*3\s*\|\s*0\s*\|\s*100%/);
    expect(text).toMatch(/\|\s*fr\s*\|\s*3\s*\|\s*2\s*\|\s*1\s*\|\s*67%/);
    expect(text).toMatch(/1 string.*no longer used.*--prune/);
  });
});

describe("smart mode (C3-9)", () => {
  it("an unpruned removed string missing a locale doesn't trap smart mode in translate", async () => {
    fixture({ withState: true });
    await smartCommand(project, { yes: true });
    expect(translateCommand).not.toHaveBeenCalled();
    expect(out.join("\n")).toMatch(/Coverage:\s+100%/);
  });

  it("translates at most once per run: if gaps remain, it says so and moves on to setup", async () => {
    fixture({ withState: true, frMissing: [READY] });
    // No library installed yet, so after translate smart mode should reach setup.
    write("package.json", JSON.stringify({ dependencies: { next: "15.5.0" } }));
    await smartCommand(project, { yes: true });
    expect(translateCommand).toHaveBeenCalledTimes(1);
    expect(setupCommand).toHaveBeenCalled();
    expect(out.join("\n")).toMatch(/1 translation.*still missing.*fr.*transia status/s);
    // …said once, not at every later step (R13b review).
    expect(out.join("\n").match(/still missing/g)).toHaveLength(1);
  });
});

describe("smart mode retries project registration (C3-12 / E3-3)", () => {
  it("registers a project init couldn't, saving its id and the project key", async () => {
    fixture({ projectId: null });
    write(".gitignore", "node_modules\n");
    const apiKey = ["trn", "proj", "testvalue"].join("_");
    vi.mocked(createProject).mockResolvedValue({ project: { _id: "proj_new", name: "x", publicKey: "pk_x", apiKey } });
    await atTty(() => smartCommand(project, { yes: true }));
    expect(createProject).toHaveBeenCalledTimes(1);
    expect(loadConfig(project).projectId).toBe("proj_new");
    expect(readFileSync(join(project, ".env.local"), "utf-8")).toContain(`TRANSIA_PROJECT_API_KEY=${apiKey}`);
    expect(readFileSync(join(project, ".gitignore"), "utf-8")).toMatch(/^\.env\.local$/m);
  });

  it("an offline retry doesn't stop smart mode, and says it will try again", async () => {
    fixture({ projectId: null });
    vi.mocked(createProject).mockRejectedValue(new Error("fetch failed"));
    await atTty(() => smartCommand(project, { yes: true }));
    expect(loadConfig(project).projectId).toBeUndefined();
    expect(out.join("\n")).toMatch(/isn't registered.*try again/);
    expect(out.join("\n")).toMatch(/Coverage:/);
  });

  it("never registers unattended (CI, no terminal) — even with --yes; says how to do it", async () => {
    // A CI registration strands the one-time key in a throwaway workspace and
    // every later run hits 409 "name exists" (R13b review, Important).
    fixture({ projectId: null });
    await smartCommand(project, { yes: true });
    expect(createProject).not.toHaveBeenCalled();
    expect(out.join("\n")).toMatch(/isn't registered.*run `transia` in a terminal/s);
  });

  it("a name conflict at a terminal asks for another name and registers under it", async () => {
    fixture({ projectId: null });
    const prompts = await import("@inquirer/prompts");
    const inputSpy = vi.mocked(prompts.input).mockResolvedValue("my-app-web");
    vi.mocked(createProject)
      .mockRejectedValueOnce(new TransiaError(ExitCode.GENERAL_ERROR, "API error (409): taken", { status: 409, code: "project_name_taken" }))
      .mockResolvedValueOnce({ project: { _id: "proj_2", name: "my-app-web", publicKey: "pk_2", apiKey: "k2" } });
    await atTty(() => smartCommand(project, {}));
    expect(inputSpy).toHaveBeenCalled();
    expect(vi.mocked(createProject).mock.calls[1][0].name).toBe("my-app-web");
    expect(loadConfig(project).projectId).toBe("proj_2");
  });

  it("a name conflict (409) says so instead of promising a retry", async () => {
    fixture({ projectId: null });
    vi.mocked(createProject).mockRejectedValue(
      new TransiaError(ExitCode.GENERAL_ERROR, "API error (409): A project with this name already exists", { status: 409 }),
    );
    await atTty(() => smartCommand(project, { yes: true }));
    const text = out.join("\n");
    expect(text).toMatch(/already has a project named/);
    expect(text).not.toMatch(/try again/);
  });

  it("only projectId/publicKey are added to the committed config — nothing dropped or injected", async () => {
    fixture({ projectId: null });
    const cfgPath = join(project, "transia.config.json");
    const raw = JSON.parse(readFileSync(cfgPath, "utf-8"));
    writeFileSync(cfgPath, JSON.stringify({ $schema: "https://transia.dev/schema.json", ...raw }, null, 2));
    vi.mocked(createProject).mockResolvedValue({ project: { _id: "proj_new", name: "x", publicKey: "pk_x", apiKey: "k" } });
    await atTty(() => smartCommand(project, { yes: true }));
    const after = JSON.parse(readFileSync(cfgPath, "utf-8"));
    expect(after).toEqual({ $schema: "https://transia.dev/schema.json", ...raw, projectId: "proj_new", publicKey: "pk_x" });
  });

  it("registered but .env.local can't be written: kept as registered, says where to get the key", async () => {
    fixture({ projectId: null });
    mkdirSync(join(project, ".env.local")); // a directory: the key write fails
    vi.mocked(createProject).mockResolvedValue({ project: { _id: "proj_new", name: "x", publicKey: "pk_x", apiKey: "k" } });
    await atTty(() => smartCommand(project, { yes: true }));
    const text = out.join("\n");
    expect(loadConfig(project).projectId).toBe("proj_new");
    expect(text).toMatch(/couldn't write .env.local/);
    expect(text).not.toMatch(/isn't registered/);
  });

  it("doesn't call the server when the project is already registered", async () => {
    fixture();
    await smartCommand(project, { yes: true });
    expect(createProject).not.toHaveBeenCalled();
  });
});

describe("interactive init accepts real BCP-47 tags (C3-12)", () => {
  it("zh-Hans, es-419, zh-Hant-TW are valid; garbage and canonical duplicates are not", async () => {
    const { validateLocaleInput } = await vi.importActual<typeof import("../../src/commands/init")>("../../src/commands/init");
    expect(validateLocaleInput("es, zh-Hans, es-419, zh-Hant-TW")).toBe(true);
    expect(validateLocaleInput("es,not a locale")).toMatch(/Invalid locale: "not a locale"/);
    expect(validateLocaleInput("es,ES")).toMatch(/twice/);
    expect(validateLocaleInput(" , ")).toMatch(/At least one/);
  });
});

describe("smart mode — a broken catalog doesn't hide the login prompt (R13b review)", () => {
  it("logged out + malformed fr.json → the login hint, not a parse error", async () => {
    fixture();
    writeFileSync(join(project, "messages/fr.json"), "{ not json");
    vi.mocked(loadCredentials).mockReturnValue(null);
    await smartCommand(project, { yes: true });
    expect(out.join("\n")).toMatch(/not logged in/);
  });
});

describe("status with files that don't parse (R13b review)", () => {
  it("never recommends --prune and never claims a clean 100%", async () => {
    fixture();
    // The applied component no longer parses: its key would look 'unused'.
    write("src/components/Cta.tsx", "export function Cta( {\n");
    await statusCommand(project);
    const text = out.join("\n");
    expect(text).not.toMatch(/--prune/);
    expect(text).not.toMatch(/\|\s*100%\s*\|/);
    expect(text).toMatch(/couldn't be parsed/);
  });
});

describe("C4-3: smart mode in SEO prefix mode with routes not yet moved", () => {
  it("doesn't claim 'fully set up' — it names the move as the last step", async () => {
    fixture();
    const cfg = JSON.parse(readFileSync(join(project, "transia.config.json"), "utf-8"));
    writeFileSync(join(project, "transia.config.json"), JSON.stringify({ ...cfg, routing: "prefix" }));
    await smartCommand(project, { yes: true });
    const text = out.join("\n");
    expect(text).not.toMatch(/fully set up/);
    expect(text).toMatch(/setup --seo --move/);
  });
});
