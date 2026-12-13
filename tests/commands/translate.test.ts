import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, readFileSync, unlinkSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TranslationRequest } from "../../src/ai/provider";

// R8 (audit BT-6, BT-8, E2-11, BT-2): per-locale truth in reporting and usage,
// only the work each locale needs, no paying twice for what the committed
// catalogs already hold, and a non-zero exit when anything was left behind.

const behaviour: { fail?: (req: TranslationRequest) => Error | undefined; drop?: (req: TranslationRequest, key: string, original: string) => boolean } = {};
const calls: TranslationRequest[] = [];
vi.mock("../../src/ai/provider", async (orig) => {
  const actual: any = await orig();
  return {
    ...actual,
    createProvider: () => ({
      name: "fake",
      destroy() {},
      async translate(req: TranslationRequest) {
        calls.push(req);
        const err = behaviour.fail?.(req);
        if (err) throw err;
        const translations = new Map<string, string>();
        for (const s of req.strings) {
          if (behaviour.drop?.(req, s.key, s.original)) continue;
          translations.set(s.key, `[${req.targetLocale}] ${s.original}`);
        }
        return { translations, provider: "fake", model: "m", tokensUsed: 7 * req.strings.length };
      },
    }),
  };
});
vi.mock("../../src/utils/keys", () => ({ loadApiKey: vi.fn(() => "test-key"), clearKeys: () => {} }));
vi.mock("../../src/api/client", () => ({ logUsage: vi.fn(async () => {}) }));

import { translateCommand } from "../../src/commands/translate";
import { logUsage } from "../../src/api/client";
import { TransiaError, ExitCode } from "../../src/utils/errors";

let root: string;
let out: string[];
const SRC = `export function App() {\n  return (<main><h1>Welcome home</h1><p>Plans for every team</p><button>Get started</button></main>);\n}\n`;

beforeEach(() => {
  calls.length = 0;
  behaviour.fail = undefined;
  behaviour.drop = undefined;
  vi.mocked(logUsage).mockClear();
  process.exitCode = undefined;
  root = mkdtempSync(join(tmpdir(), "transia-translate-"));
  mkdirSync(join(root, "src"));
  writeFileSync(join(root, "src", "App.tsx"), SRC);
  writeFileSync(
    join(root, "transia.config.json"),
    JSON.stringify({
      version: 1,
      sourceLocale: "en",
      targetLocales: ["es", "de"],
      provider: { name: "gemini" },
      include: ["src/**/*.tsx"],
      output: { format: "next-intl", path: "locales" },
    }),
  );
  out = [];
  vi.spyOn(console, "log").mockImplementation((...a) => void out.push(a.join(" ")));
  vi.spyOn(process.stdout, "write").mockImplementation((c: any) => (out.push(String(c)), true));
  vi.spyOn(process.stderr, "write").mockImplementation((c: any) => (out.push(String(c)), true));
});
afterEach(() => {
  vi.restoreAllMocks();
  process.exitCode = undefined;
  rmSync(root, { recursive: true, force: true });
});

describe("translate — per-locale truth (R8)", () => {
  it("BT-6: usage is reported per locale with that locale's own numbers", async () => {
    await translateCommand(root, {});
    const reports = vi.mocked(logUsage).mock.calls.map((c) => c[0]);
    expect(reports).toEqual([
      expect.objectContaining({ locale: "es", stringsTranslated: 3, tokensUsed: 21 }),
      expect.objectContaining({ locale: "de", stringsTranslated: 3, tokensUsed: 21 }),
    ]);
  });

  it("BT-8: a locale gets only the strings IT is missing", async () => {
    await translateCommand(root, {});
    calls.length = 0;
    // A new locale is added: only it is translated; es/de aren't re-sent.
    const cfg = JSON.parse(readFileSync(join(root, "transia.config.json"), "utf8"));
    cfg.targetLocales = ["es", "de", "fr"];
    writeFileSync(join(root, "transia.config.json"), JSON.stringify(cfg));
    await translateCommand(root, {});
    expect(calls.map((c) => c.targetLocale)).toEqual(["fr"]);
  });

  it("BT-8: a fresh clone (no state file) reuses the committed catalogs instead of paying again", async () => {
    await translateCommand(root, {});
    unlinkSync(join(root, ".transia-state.json")); // state is git-ignored
    calls.length = 0;
    await translateCommand(root, {});
    expect(calls).toHaveLength(0);
    expect(existsSync(join(root, ".transia-state.json"))).toBe(true);
  });

  it("E2-11: a locale whose requests all failed is not reported as translated; exit is non-zero", async () => {
    behaviour.fail = (req) =>
      req.targetLocale === "de" ? new TransiaError(ExitCode.NETWORK_ERROR, "All 4 attempts failed: HTTP 503") : undefined;
    await translateCommand(root, {});
    const text = out.join("\n");
    expect(text).not.toMatch(/✔ Translated to de/);
    expect(text).toMatch(/de.*0\/3/);
    expect(text).toMatch(/503/);
    expect(process.exitCode).toBe(ExitCode.PARTIAL_ERROR);
    expect(vi.mocked(logUsage).mock.calls.map((c) => c[0].locale)).toEqual(["es"]);
  });

  it("BT-2: a string the model keeps leaving out is reported and fails the run", async () => {
    behaviour.drop = (_req, _key, original) => original === "Get started";
    await translateCommand(root, {});
    const text = out.join("\n");
    expect(text).toMatch(/not returned|left out/i);
    expect(text).toMatch(/App\.tsx/);
    expect(process.exitCode).toBe(ExitCode.PARTIAL_ERROR);
  });
});

describe("R8a review — command", () => {
  it("#4 usage carries the project API key (the server discards logs without it)", async () => {
    process.env.TRANSIA_PROJECT_API_KEY = "trn_proj_test";
    try {
      await translateCommand(root, {});
      expect(vi.mocked(logUsage).mock.calls[0][0]).toMatchObject({ projectApiKey: "trn_proj_test" });
    } finally {
      delete process.env.TRANSIA_PROJECT_API_KEY;
    }
  });

  it("#5 a catalog value the validator rejects is REPLACED by the paid re-translation", async () => {
    mkdirSync(join(root, "locales"), { recursive: true });
    await translateCommand(root, {});
    const es = JSON.parse(readFileSync(join(root, "locales", "es.json"), "utf8"));
    const key = Object.keys(es).find((k) => es[k].includes("Welcome home"))!;
    es[key] = "Bienvenido {roto"; // broken ICU left in the committed catalog
    writeFileSync(join(root, "locales", "es.json"), JSON.stringify(es));
    unlinkSync(join(root, ".transia-state.json"));
    await translateCommand(root, {});
    const after = JSON.parse(readFileSync(join(root, "locales", "es.json"), "utf8"));
    expect(after[key]).toBe("[es] Welcome home");
  });

  it("#9 a complete run after a partial one leaves no stale non-zero exit code", async () => {
    behaviour.drop = (_r, _k, original) => original === "Get started";
    await translateCommand(root, {});
    expect(process.exitCode).toBe(ExitCode.PARTIAL_ERROR);
    behaviour.drop = undefined;
    await translateCommand(root, {});
    expect(process.exitCode ?? 0).toBe(0);
  });
});

describe("R9 — money + secrets", () => {
  const setProvider = (provider: Record<string, string>) => {
    const cfg = JSON.parse(readFileSync(join(root, "transia.config.json"), "utf8"));
    cfg.provider = provider;
    writeFileSync(join(root, "transia.config.json"), JSON.stringify(cfg));
  };

  it("C3-1: managed mode doesn't log usage again (the server already recorded it)", async () => {
    setProvider({ name: "managed" });
    process.env.TRANSIA_PROJECT_API_KEY = "trn_proj_test";
    try {
      await translateCommand(root, {});
    } finally {
      delete process.env.TRANSIA_PROJECT_API_KEY;
    }
    expect(calls.length).toBeGreaterThan(0);
    expect(vi.mocked(logUsage)).not.toHaveBeenCalled();
  });

  it("C3-15: usage names the provider that actually translated, not 'auto'", async () => {
    setProvider({ name: "auto" });
    await translateCommand(root, {});
    expect(vi.mocked(logUsage).mock.calls[0][0].provider).toBe("fake");
  });

  it("C3-2: --provider other than the configured one never reuses that provider's apiKeyEnv", async () => {
    const { loadApiKey } = await import("../../src/utils/keys");
    setProvider({ name: "openai", apiKeyEnv: "MY_OPENAI_KEY" });
    vi.mocked(loadApiKey).mockClear();
    await translateCommand(root, { provider: "gemini" });
    expect(vi.mocked(loadApiKey).mock.calls[0][1]).toBe("gemini");
    expect(vi.mocked(loadApiKey).mock.calls[0][2]).toBeUndefined();
  });
});

describe("R9 review — command", () => {
  it("M1: config 'auto' + apiKeyEnv still uses that env var with a --provider override", async () => {
    const { loadApiKey } = await import("../../src/utils/keys");
    const cfg = JSON.parse(readFileSync(join(root, "transia.config.json"), "utf8"));
    cfg.provider = { name: "auto", apiKeyEnv: "MY_KEY" };
    writeFileSync(join(root, "transia.config.json"), JSON.stringify(cfg));
    vi.mocked(loadApiKey).mockClear();
    await translateCommand(root, { provider: "openai" });
    expect(vi.mocked(loadApiKey).mock.calls[0][2]).toBe("MY_KEY");
  });

  it("M3: warns when shipped catalogs still hold redaction placeholders from older runs", async () => {
    mkdirSync(join(root, "locales"), { recursive: true });
    writeFileSync(join(root, "locales", "en.json"), JSON.stringify({ paste_key_abc123: "[OPENAI_KEY_REDACTED]" }));
    await translateCommand(root, {});
    expect(out.join("\n")).toMatch(/REDACTED/);
  });
});

describe("R11 / C3-10 — locale drift", () => {
  it("warns when the app's wired locales miss a configured one (run setup to wire it)", async () => {
    mkdirSync(join(root, "i18n"), { recursive: true });
    writeFileSync(join(root, "i18n", "routing.ts"), `export const routing = defineRouting({ locales: ["en", "es"], defaultLocale: "en" });\n`);
    await translateCommand(root, {});
    const text = out.join("\n");
    expect(text).toMatch(/i18n\/routing\.ts/);
    expect(text).toMatch(/\bde\b/);
    expect(text).toMatch(/transia setup/);
  });
});

describe("R11 — a locale added AFTER apply is translated (applied strings are still live)", () => {
  const addLocale = (l: string) => {
    const cfg = JSON.parse(readFileSync(join(root, "transia.config.json"), "utf8"));
    cfg.targetLocales = [...cfg.targetLocales, l];
    writeFileSync(join(root, "transia.config.json"), JSON.stringify(cfg));
  };

  it("source rewritten to t() calls: the new locale still gets every string", async () => {
    const { applyCommand } = await import("../../src/commands/apply");
    await translateCommand(root, {});
    await applyCommand(root, { typecheck: false });
    expect(readFileSync(join(root, "src", "App.tsx"), "utf8")).toMatch(/t\("welcome_home_/);
    addLocale("fr");
    calls.length = 0;
    await translateCommand(root, {});
    expect(calls.map((c) => c.targetLocale)).toEqual(["fr"]);
    expect(calls[0].strings.map((s) => s.original).sort()).toEqual(["Get started", "Plans for every team", "Welcome home"]);
    const fr = JSON.parse(readFileSync(join(root, "locales", "fr.json"), "utf8"));
    expect(Object.values(fr)).toContain("[fr] Welcome home");
  });

  it("…also on a fresh clone with no state file (originals come from the source catalog)", async () => {
    const { applyCommand } = await import("../../src/commands/apply");
    await translateCommand(root, {});
    await applyCommand(root, { typecheck: false });
    unlinkSync(join(root, ".transia-state.json"));
    addLocale("fr");
    calls.length = 0;
    await translateCommand(root, {});
    expect(calls.map((c) => c.targetLocale)).toEqual(["fr"]);
    expect(calls[0].strings).toHaveLength(3);
  });
});

describe("R11 follow-up review — edited English copy after apply is never reverted or mistranslated", () => {
  const editEnglish = () => {
    const path = join(root, "locales", "en.json");
    const en = JSON.parse(readFileSync(path, "utf8"));
    const key = Object.keys(en).find((k) => en[k] === "Welcome home")!;
    en[key] = "Welcome home, friend";
    writeFileSync(path, JSON.stringify(en));
    return key;
  };

  it("#1 --force after apply keeps the edited English and doesn't re-translate the stale text", async () => {
    const { applyCommand } = await import("../../src/commands/apply");
    await translateCommand(root, {});
    await applyCommand(root, { typecheck: false });
    const key = editEnglish();
    calls.length = 0;
    await translateCommand(root, { force: true });
    expect(JSON.parse(readFileSync(join(root, "locales", "en.json"), "utf8"))[key]).toBe("Welcome home, friend");
    expect(calls.flatMap((c) => c.strings.map((s) => s.original))).not.toContain("Welcome home");
    expect(out.join("\n")).toMatch(/edited/i);
  });

  it("#2 a new locale never gets a translation of the stale English", async () => {
    const { applyCommand } = await import("../../src/commands/apply");
    await translateCommand(root, {});
    await applyCommand(root, { typecheck: false });
    const key = editEnglish();
    const cfg = JSON.parse(readFileSync(join(root, "transia.config.json"), "utf8"));
    cfg.targetLocales = [...cfg.targetLocales, "fr"];
    writeFileSync(join(root, "transia.config.json"), JSON.stringify(cfg));
    calls.length = 0;
    await translateCommand(root, {});
    expect(calls.flatMap((c) => c.strings.map((s) => s.original))).not.toContain("Welcome home");
    const fr = JSON.parse(readFileSync(join(root, "locales", "fr.json"), "utf8"));
    expect(fr[key]).toBeUndefined();
    expect(out.join("\n")).toMatch(/edited/i);
  });
});

describe("R13a — translate safety", () => {
  it("E3-1: state is saved at the current version (no 'Migrating…' on every later run)", async () => {
    await translateCommand(root, {});
    expect(JSON.parse(readFileSync(join(root, ".transia-state.json"), "utf8")).version).toBe(2);
    await translateCommand(root, { force: true });
    expect(JSON.parse(readFileSync(join(root, ".transia-state.json"), "utf8")).version).toBe(2);
    out.length = 0;
    await translateCommand(root, {});
    expect(out.join("\n")).not.toMatch(/Migrating state file/);
  });

  it("C3-6: --target must be a configured locale (no path escape, no case-variant duplicates)", async () => {
    await expect(translateCommand(root, { target: "../../escaped" })).rejects.toMatchObject({ code: ExitCode.CONFIG_ERROR });
    await expect(translateCommand(root, { target: "fr" })).rejects.toThrow(/targetLocales/);
    await translateCommand(root, { target: "DE" });
    // (directory listing, not existsSync: macOS's file system is case-insensitive)
    const { readdirSync } = await import("node:fs");
    expect(readdirSync(join(root, "locales"))).toContain("de.json");
    expect(readdirSync(join(root, "locales"))).not.toContain("DE.json");
  });

  it("R13a review: --target edge inputs — empty is an error, duplicates collapse", async () => {
    await expect(translateCommand(root, { target: " , " })).rejects.toMatchObject({ code: ExitCode.CONFIG_ERROR });
    await translateCommand(root, { target: "es,ES,es" });
    expect(calls.filter((c) => c.targetLocale === "es")).toHaveLength(1);
    expect(out.join("\n")).not.toMatch(/es, es/);
  });

  it("R13a review: --prune --target never creates a catalog for an untranslated locale", async () => {
    const cfg = JSON.parse(readFileSync(join(root, "transia.config.json"), "utf8"));
    cfg.targetLocales = ["es", "de", "fr"];
    writeFileSync(join(root, "transia.config.json"), JSON.stringify(cfg));
    await translateCommand(root, { target: "es,de" });
    await translateCommand(root, { prune: true, target: "es" });
    const { readdirSync } = await import("node:fs");
    expect(readdirSync(join(root, "locales"))).not.toContain("fr.json");
  });

  it("R13a review: a malformed catalog fails BEFORE anything is paid for", async () => {
    await translateCommand(root, { target: "es" });
    writeFileSync(join(root, "locales", "de.json"), "{ not json");
    writeFileSync(join(root, "src", "App.tsx"), SRC.replace("Welcome home", "Welcome back home"));
    calls.length = 0;
    await expect(translateCommand(root, { prune: true, target: "es" })).rejects.toThrow(/de\.json/);
    expect(calls).toHaveLength(0);
  });

  it("R13a review: an old v1 state file isn't announced as a migration every run", async () => {
    await translateCommand(root, {});
    const sp = join(root, ".transia-state.json");
    writeFileSync(sp, JSON.stringify({ ...JSON.parse(readFileSync(sp, "utf8")), version: 1 }));
    out.length = 0;
    await translateCommand(root, {});
    expect(out.join("\n")).not.toMatch(/Migrating state file/);
  });

  it("C3-13: --prune with --target still prunes every configured locale (no orphaned keys)", async () => {
    await translateCommand(root, {});
    const de0 = JSON.parse(readFileSync(join(root, "locales", "de.json"), "utf8"));
    const gone = Object.keys(de0).find((k) => de0[k].includes("Get started"))!;
    writeFileSync(join(root, "src", "App.tsx"), SRC.replace("<button>Get started</button>", ""));
    await translateCommand(root, { prune: true, target: "es" });
    for (const l of ["en", "es", "de"]) {
      expect(JSON.parse(readFileSync(join(root, "locales", `${l}.json`), "utf8"))[gone], l).toBeUndefined();
    }
  });
});
