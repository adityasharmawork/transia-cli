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
  /** Tokens the failed call still cost (billing/usage must count them). */
  tokensUsed: number;
  constructor(message: string, tokensUsed = 0) {
    super(message);
    this.name = "ResponseFormatError";
    this.tokensUsed = tokensUsed;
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

/** The string entries of `obj`, or of a child object (`{"translations": {…}, "note": …}`). */
function dictCandidates(obj: Record<string, unknown>): Array<Record<string, string>> {
  const toStrings = (o: Record<string, unknown>) => {
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(o)) if (typeof v === "string") out[k] = v;
    return out;
  };
  const dicts = [toStrings(obj)];
  for (const v of Object.values(obj)) {
    if (v && typeof v === "object" && !Array.isArray(v)) dicts.push(toStrings(v as Record<string, unknown>));
  }
  return dicts;
}

/**
 * Parse a model's translation reply into `key -> string`. Tolerates what models
 * actually send: markdown fences, a preamble or trailing note (which may itself
 * mention `{name}`), and a wrapper object (`{"translations": {…}}`). When the
 * reply holds several objects — an echo of the input, a format example — the
 * one with the MOST of the requested keys wins, and the LAST on a tie (the
 * answer follows the echo): an echoed English input must never be taken as the
 * translation. Only top-level objects are considered, in one linear scan.
 * Throws ResponseFormatError when no object carries any requested key.
 */
export function parseTranslationJson(text: string, expectedKeys?: string[]): Record<string, string> {
  const expected = expectedKeys ? new Set(expectedKeys) : null;
  const candidates: string[] = [text.trim()];
  for (const m of text.matchAll(/```(?:json)?\s*([\s\S]*?)```/gi)) candidates.push(m[1].trim());
  for (let i = text.indexOf("{"); i !== -1; ) {
    const end = objectEnd(text, i);
    if (end === -1) break; // unbalanced from here to the end (truncated / prose)
    candidates.push(text.slice(i, end));
    i = text.indexOf("{", end);
  }

  let best: Record<string, string> | null = null;
  let bestScore = 0;
  for (const candidate of candidates) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(candidate);
    } catch {
      continue;
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) continue;
    for (const dict of dictCandidates(parsed as Record<string, unknown>)) {
      const keys = Object.keys(dict);
      const score = expected ? keys.filter((k) => expected.has(k)).length : keys.length;
      if (score > 0 && score >= bestScore) {
        best = dict;
        bestScore = score;
      }
    }
  }
  if (!best) throw new ResponseFormatError("The model's reply didn't contain a translation JSON object");
  return best;
}

/**
 * The shared tail of every provider: a missing body or an unparseable one is a
 * ResponseFormatError that still carries what the call cost.
 */
export function parseReply(
  content: string | undefined,
  expectedKeys: string[],
  tokensUsed: number,
  label: string,
): Map<string, string> {
  if (!content) throw new ResponseFormatError(`${label} returned an empty response`, tokensUsed);
  try {
    return new Map(Object.entries(parseTranslationJson(content, expectedKeys)));
  } catch (error) {
    if (error instanceof ResponseFormatError) error.tokensUsed = tokensUsed;
    throw error;
  }
}

/**
 * Providers retire model IDs (gemini-2.0-flash, claude-sonnet-4-5-20250929…).
 * Their "no such model" answer is then a 404 — or a 400 naming the model —
 * on every batch. Turn it into a config error that stops the run and says what
 * to change, instead of a raw HTTP error per batch.
 */
export function explainUnavailableModel(error: unknown, label: string, model: string, isDefault: boolean): unknown {
  if (!(error instanceof TransiaError) || error.code !== ExitCode.NETWORK_ERROR) return error;
  const m = error.message;
  const gone =
    /\(HTTP 404\)/.test(m) ||
    (/\(HTTP 400\)/.test(m) &&
      (/model_not_found/.test(m) ||
        (m.includes(model) &&
          /not (?:found|supported|available)|does ?n[o']t exist|no longer (?:available|accessible)|deprecated|unknown model|invalid model/i.test(m))));
  if (!gone) return error;
  const fix = isDefault
    ? `Transia's default ${label} model "${model}" is no longer available, or this key can't use it. Update transia (npm i -g transia@latest), or set provider.model in transia.config.json to a current ${label} model.`
    : `${label} doesn't serve the model "${model}" (it may have been retired, or this key can't use it). Set provider.model in transia.config.json to a current ${label} model.`;
  return new TransiaError(ExitCode.CONFIG_ERROR, `${fix}\n  Provider said: ${m}`);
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
  // A blank model means "use the default" (sending "" fails every request).
  model = model?.trim() || undefined;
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
