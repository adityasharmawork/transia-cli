import { inspect } from "node:util";
import { TransiaError, ExitCode } from "./errors.js";
import { logger } from "./logger.js";
import { loadProjectEnv } from "./env.js";

const DEFAULT_ENV_VARS: Record<string, string> = {
  openai: "OPENAI_API_KEY",
  anthropic: "ANTHROPIC_API_KEY",
  gemini: "GEMINI_API_KEY",
  grok: "XAI_API_KEY",
};

// Priority order for auto-detection: cheapest/fastest first
const AUTO_DETECT_ORDER = ["gemini", "grok", "openai", "anthropic"] as const;

class SecureKey {
  private _value: string;

  constructor(value: string) {
    this._value = value;
  }

  get value(): string {
    return this._value;
  }

  clear(): void {
    this._value = "x".repeat(this._value.length);
  }

  toJSON(): string {
    return "[REDACTED]";
  }

  toString(): string {
    return "[REDACTED]";
  }

  [inspect.custom](): string {
    return "[REDACTED]";
  }
}

let _activeKey: SecureKey | null = null;
let _detectedProvider: string | null = null;

/**
 * Returns the provider name that was auto-detected from env vars.
 * Only set when provider is "auto".
 */
export function getDetectedProvider(): string | null {
  return _detectedProvider;
}

/**
 * Load the API key for a specific provider from the user's .env files.
 *
 * @param projectRoot - Project root directory
 * @param provider - Provider name (openai, anthropic, gemini, grok)
 * @param customEnvVar - Optional custom env var name from transia.config.json
 */
/**
 * Which provider a key belongs to, from its published prefix, or null. Used when
 * `provider` is "auto" but the key comes from a custom `apiKeyEnv` — without it
 * the key used to fall back to OpenAI, sending e.g. a Gemini key to
 * api.openai.com (audit C3-2). `sk-ant-` must be tested before `sk-`.
 */
export function providerForKey(key: string): string | null {
  if (key.startsWith("sk-ant-")) return "anthropic";
  if (key.startsWith("AIza")) return "gemini";
  if (key.startsWith("xai-")) return "grok";
  // Only OpenAI's own formats. Many OpenAI-COMPATIBLE services also issue `sk-`
  // keys (OpenRouter `sk-or-`, DeepSeek, Moonshot, DashScope…) — those must
  // never be sent to api.openai.com.
  if (/^sk-(?:proj|svcacct|admin)-/.test(key) || (key.startsWith("sk-") && key.includes("T3BlbkFJ"))) return "openai";
  return null;
}

/**
 * Refuse a key that clearly isn't `provider`'s: one whose prefix names another
 * provider, or an OpenRouter key (OpenAI-compatible, but Transia would send it
 * to api.openai.com). An unrecognised key for an explicit provider is allowed
 * (formats change; the provider itself will reject a bad one).
 */
function assertKeyMatches(key: string, provider: string, envVar: string): void {
  const owner = providerForKey(key);
  if (owner && owner !== provider) {
    throw new TransiaError(
      ExitCode.CONFIG_ERROR,
      `The key in ${envVar} looks like a ${owner} key, not ${provider}. Use ${DEFAULT_ENV_VARS[owner] ?? `"provider": "${owner}"`} for it.`,
    );
  }
  if (key.startsWith("sk-or-")) {
    throw new TransiaError(
      ExitCode.CONFIG_ERROR,
      `The key in ${envVar} is an OpenRouter key, which isn't an OpenAI key — Transia would send it to api.openai.com. Use an OpenAI, Anthropic, Gemini or Grok key.`,
    );
  }
}

export function loadApiKey(
  projectRoot: string,
  provider: string,
  customEnvVar?: string,
  priority?: string[],
): string {
  // Load .env.local then .env into process.env (shared with managed mode).
  loadProjectEnv(projectRoot);

  // Handle "auto" provider: detect which API key is available
  if (provider === "auto" && !customEnvVar) {
    const detectOrder = priority && priority.length > 0
      ? priority
      : AUTO_DETECT_ORDER;
    for (const candidate of detectOrder) {
      const envVar = DEFAULT_ENV_VARS[candidate];
      const key = process.env[envVar];
      if (key) {
        delete process.env[envVar];
        assertKeyMatches(key, candidate, envVar);
        _activeKey = new SecureKey(key);
        _detectedProvider = candidate;
        logger.info(`Auto-detected provider: ${candidate} (from ${envVar})`);
        return _activeKey.value;
      }
    }
    throw new TransiaError(
      ExitCode.AUTH_ERROR,
      `No API key found. Add one of these to your .env or .env.local file:\n\n` +
        `  GEMINI_API_KEY=your-key       (Google Gemini)\n` +
        `  XAI_API_KEY=your-key          (Grok)\n` +
        `  OPENAI_API_KEY=your-key       (OpenAI)\n` +
        `  ANTHROPIC_API_KEY=your-key    (Anthropic Claude)\n\n` +
        `  Transia automatically detects whichever key you provide.`,
    );
  }

  // Determine which env var to read
  const envVar = customEnvVar ?? DEFAULT_ENV_VARS[provider];
  if (!envVar) {
    throw new TransiaError(
      ExitCode.CONFIG_ERROR,
      `Unknown provider "${provider}". Supported: openai, anthropic, gemini, grok, auto. Or set "apiKeyEnv" in your config.`,
    );
  }

  const key = process.env[envVar];

  // Clean up from process.env immediately
  delete process.env[envVar];

  if (!key) {
    throw new TransiaError(
      ExitCode.AUTH_ERROR,
      `Missing API key. Add ${envVar} to your .env or .env.local file.\n` +
        (customEnvVar
          ? `  (Using custom variable name from transia.config.json)`
          : `  You can also set a custom variable name with "apiKeyEnv" in transia.config.json`),
    );
  }

  if (provider === "auto") {
    const detected = providerForKey(key);
    if (!detected) {
      throw new TransiaError(
        ExitCode.CONFIG_ERROR,
        `Can't tell which AI provider the key in ${envVar} belongs to. Set "provider": { "name": "openai" | "anthropic" | "gemini" | "grok" } in transia.config.json.`,
      );
    }
    _detectedProvider = detected;
    logger.info(`Auto-detected provider: ${detected} (from ${envVar})`);
  } else {
    assertKeyMatches(key, provider, envVar);
  }

  _activeKey = new SecureKey(key);
  return _activeKey.value;
}

export function clearKeys(): void {
  if (_activeKey) {
    _activeKey.clear();
    _activeKey = null;
  }
  _detectedProvider = null;
  logger.debug("API keys cleared from memory");
}
