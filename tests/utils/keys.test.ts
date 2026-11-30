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
