import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadApiKey, getDetectedProvider, clearKeys } from "../../src/utils/keys";

// R9 / C3-2: a key is only ever sent to the provider it belongs to.
describe("loadApiKey — auto + apiKeyEnv", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "transia-keys-"));
  });
  afterEach(() => {
    delete process.env.MY_KEY;
    clearKeys();
    rmSync(dir, { recursive: true, force: true });
  });

  const cases: Array<[string, string]> = [
    ["AIzaSyD-example-key-0000000000000000000", "gemini"],
    ["sk-ant-api03-example", "anthropic"],
    ["sk-proj-example", "openai"],
    ["xai-example", "grok"],
  ];
  for (const [key, provider] of cases) {
    it(`a ${provider} key in a custom env var is routed to ${provider}`, () => {
      process.env.MY_KEY = key;
      expect(loadApiKey(dir, "auto", "MY_KEY")).toBe(key);
      expect(getDetectedProvider()).toBe(provider);
    });
  }

  it("a key whose provider can't be told refuses (never guesses 'openai')", () => {
    process.env.MY_KEY = "mystery-123";
    expect(() => loadApiKey(dir, "auto", "MY_KEY")).toThrow(/provider/i);
  });
});

describe("R9 review — OpenAI-compatible keys never reach api.openai.com", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "transia-keys2-"));
  });
  afterEach(() => {
    delete process.env.MY_KEY;
    delete process.env.OPENAI_API_KEY;
    delete process.env.GEMINI_API_KEY;
    clearKeys();
    rmSync(dir, { recursive: true, force: true });
  });

  it("auto + apiKeyEnv: an OpenRouter / other sk- key is refused, real OpenAI formats accepted", () => {
    for (const k of ["sk-or-v1-abc", "sk-1234567890abcdef"]) {
      process.env.MY_KEY = k;
      expect(() => loadApiKey(dir, "auto", "MY_KEY"), k).toThrow(/provider/i);
    }
    // The legacy-format marker is assembled at runtime so the source never contains
    // a string secret scanners read as a real OpenAI key (it is synthetic).
    const legacy = ["sk-abcd", "T3Blbk", "FJxyz"].join("");
    for (const k of ["sk-svcacct-abc", "sk-admin-abc", legacy]) {
      process.env.MY_KEY = k;
      expect(loadApiKey(dir, "auto", "MY_KEY")).toBe(k);
      expect(getDetectedProvider()).toBe("openai");
    }
  });

  it("default auto detection refuses an OpenRouter key in OPENAI_API_KEY", () => {
    process.env.OPENAI_API_KEY = "sk-or-v1-abc";
    expect(() => loadApiKey(dir, "auto")).toThrow(/OpenRouter|isn't an OpenAI key/i);
  });

  it("an explicit provider refuses a key that clearly belongs to another provider", () => {
    process.env.OPENAI_API_KEY = "AIzaSyD-example";
    expect(() => loadApiKey(dir, "openai")).toThrow(/gemini/i);
  });
});
