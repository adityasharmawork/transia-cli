import { TransiaError, ExitCode } from "../utils/errors.js";
import { getDetectedProvider } from "../utils/keys.js";
import { buildTranslationPrompt } from "./prompts.js";

export interface TranslationRequest {
  strings: Array<{ key: string; original: string; context?: string | null }>;
  sourceLocale: string;
  targetLocale: string;
  /** Preferred translations for specific source terms. */
  glossary?: Record<string, string>;
  /** Terms to keep verbatim in every locale. */
  doNotTranslate?: string[];
  /** Tone/register for the translation. */
  formality?: "formal" | "informal" | "neutral";
  /** Catalog format — next-intl messages are ICU (affects the quoting rule). */
  format?: "next-intl" | "i18next";
}

/** Build the system/user prompt for a request, forwarding all translation controls. */
export function buildPromptForRequest(request: TranslationRequest): {
  system: string;
  user: string;
} {
  return buildTranslationPrompt({
    sourceLocale: request.sourceLocale,
    targetLocale: request.targetLocale,
    strings: request.strings,
    glossary: request.glossary,
    doNotTranslate: request.doNotTranslate,
    formality: request.formality,
    format: request.format,
  });
}

/**
 * The model answered, but not with a complete, parseable translation object —
 * truncated (output-token limit), malformed JSON, or no JSON at all. Retrying
 * the same batch tends to fail the same way, so the caller SPLITS the batch
 * instead (audit BT-7).
 */
export class ResponseFormatError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ResponseFormatError";
  }
}

/** The end index (exclusive) of the balanced JSON object starting at `start`, string-aware. */
function objectEnd(text: string, start: number): number {
  let depth = 0;
  let inString = false;
  for (let i = start; i < text.length; i++) {
    const c = text[i];
    if (inString) {
      if (c === "\\") i++;
      else if (c === '"') inString = false;
      continue;
    }
    if (c === '"') inString = true;
    else if (c === "{") depth++;
    else if (c === "}" && --depth === 0) return i + 1;
  }
  return -1;
}

/**
 * Parse a model's translation reply into `key -> string`. Tolerates what models
 * actually send: markdown fences, a preamble or trailing note (which may itself
 * mention `{name}` — so no greedy `{…}` regex), and one wrapper object
 * (`{"translations": {…}}`). Non-string values are dropped (the caller reports
 * them as missing). Throws ResponseFormatError when there is no usable object.
 */
export function parseTranslationJson(text: string): Record<string, string> {
  const candidates: string[] = [text.trim()];
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fenced) candidates.push(fenced[1].trim());
  for (let i = text.indexOf("{"); i !== -1; i = text.indexOf("{", i + 1)) {
    const end = objectEnd(text, i);
    if (end !== -1) candidates.push(text.slice(i, end));
  }

  for (const candidate of candidates) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(candidate);
    } catch {
      continue;
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) continue;
    let obj = parsed as Record<string, unknown>;
    const keys = Object.keys(obj);
    if (keys.length === 1 && obj[keys[0]] && typeof obj[keys[0]] === "object" && !Array.isArray(obj[keys[0]])) {
      obj = obj[keys[0]] as Record<string, unknown>; // {"translations": {…}}
    }
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(obj)) if (typeof v === "string") out[k] = v;
    if (Object.keys(out).length > 0) return out;
  }
  throw new ResponseFormatError("The model's reply didn't contain a translation JSON object");
}

export interface TranslationResult {
  translations: Map<string, string>; // key → translated string
  provider: string;
  model: string;
  tokensUsed: number;
}

export interface AIProvider {
  name: string;
  destroy(): void;
  translate(request: TranslationRequest): Promise<TranslationResult>;
}

// Provider registry
import { OpenAIProvider } from "./openai.js";
import { AnthropicProvider } from "./anthropic.js";
import { GeminiProvider } from "./gemini.js";
import { GrokProvider } from "./grok.js";
import { ManagedProvider } from "./managed.js";

export function createProvider(
  name: string,
  apiKey: string,
  model?: string,
  projectRoot?: string,
): AIProvider {
  // Resolve "auto" to the provider that was detected from env vars
  const resolvedName = name === "auto" ? (getDetectedProvider() ?? "openai") : name;

  switch (resolvedName) {
    case "openai":
      return new OpenAIProvider(apiKey, model);
    case "anthropic":
      return new AnthropicProvider(apiKey, model);
    case "gemini":
      return new GeminiProvider(apiKey, model);
    case "grok":
      return new GrokProvider(apiKey, model);
    case "managed":
      return new ManagedProvider(projectRoot ?? process.cwd());
    default:
      throw new TransiaError(
        ExitCode.CONFIG_ERROR,
        `Unknown provider: "${resolvedName}". Supported providers: openai, anthropic, gemini, grok, managed`,
      );
  }
}
