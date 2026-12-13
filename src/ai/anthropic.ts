import type {
  AIProvider,
  TranslationRequest,
  TranslationResult,
} from "./provider.js";
import { buildPromptForRequest, explainUnavailableModel, parseReply, ResponseFormatError } from "./provider.js";
import { TransiaError } from "../utils/errors.js";
import { withRetry } from "../utils/retry.js";
import { logger } from "../utils/logger.js";

// Claude Sonnet 4.5 (claude-sonnet-4-5-20250929) was retired on 2026-11-30.
const DEFAULT_MODEL = "claude-sonnet-5-5";
const API_URL = "https://api.anthropic.com/v1/messages";
/**
 * Room for a 50-string batch in verbose languages (4096 truncated real
 * batches); a truncated reply is still detected and the batch split (BT-7).
 * Older / smaller models cap output lower: a 400 naming max_tokens steps down
 * once to the cap the API reports (else 4096) and remembers it.
 */
const MAX_OUTPUT_TOKENS = 16000;
const FALLBACK_OUTPUT_TOKENS = 4096;

export class AnthropicProvider implements AIProvider {
  /** A 400 rejecting our max_tokens → the model's lower cap (once), else null. */
  private lowerCapFrom(error: unknown): number | null {
    if (this.maxTokens <= FALLBACK_OUTPUT_TOKENS) return null;
    if (!(error instanceof TransiaError) || !/HTTP 400/.test(error.message) || !/max_tokens/i.test(error.message)) return null;
    const reported = [...error.message.matchAll(/\b(\d{4,6})\b/g)].map((m) => Number(m[1])).filter((n) => n < this.maxTokens);
    return reported.length > 0 ? Math.max(Math.min(...reported), 1024) : FALLBACK_OUTPUT_TOKENS;
  }

  name = "anthropic";
  private apiKey: string;
  private model: string;
  private usingDefault: boolean;
  private maxTokens = MAX_OUTPUT_TOKENS;

  constructor(apiKey: string, model?: string) {
    this.apiKey = apiKey;
    this.model = model ?? DEFAULT_MODEL;
    this.usingDefault = model === undefined;
  }

  destroy(): void {
    this.apiKey = "";
  }

  async translate(request: TranslationRequest): Promise<TranslationResult> {
    const { system, user } = buildPromptForRequest(request);

    logger.debug(
      `Anthropic: Translating ${request.strings.length} strings to ${request.targetLocale} using ${this.model}`,
    );

    const call = () => withRetry(
      (signal) =>
        fetch(API_URL, {
          signal,
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "x-api-key": this.apiKey,
            "anthropic-version": "2023-06-01",
          },
          body: JSON.stringify({
            model: this.model,
            max_tokens: this.maxTokens,
            system,
            messages: [{ role: "user", content: user }],
            // Sonnet 4.5 ran without thinking when none was asked for; Sonnet 5.5
            // runs adaptive thinking at "high" by default (billed as output,
            // sharing max_tokens). "low" is the documented migration for such a
            // route. Only for this model: older ones reject the field (400).
            ...(this.model === DEFAULT_MODEL ? { output_config: { effort: "low" } } : {}),
          }),
        }),
      async (response) => {
        const data = await response.json();
        return data as {
          content: Array<{ type: string; text?: string }>;
          stop_reason?: string;
          usage?: { input_tokens: number; output_tokens: number };
        };
      },
    );

    let result: Awaited<ReturnType<typeof call>>;
    try {
      try {
        result = await call();
      } catch (error) {
        const cap = this.lowerCapFrom(error);
        if (cap === null) throw error;
        logger.debug(`Anthropic: ${this.model} caps output at ${cap} tokens — retrying with that limit`);
        this.maxTokens = cap;
        result = await call();
      }
    } catch (error) {
      throw explainUnavailableModel(error, "Anthropic", this.model, this.usingDefault);
    }

    const tokens = (result.usage?.input_tokens ?? 0) + (result.usage?.output_tokens ?? 0);
    // A safety decline: the same strings would be declined again, so fail the
    // batch once instead of splitting it (a ResponseFormatError would).
    if (result.stop_reason === "refusal") {
      throw new Error("Anthropic declined to translate this batch (stop_reason: refusal).");
    }
    if (result.stop_reason === "max_tokens") {
      throw new ResponseFormatError("Anthropic reply was truncated (max_tokens)", tokens);
    }
    // Fences, a preamble or a trailing note are all tolerated; the object with
    // the requested keys wins (never an echo of the input).
    const translations = parseReply(
      result.content
        ?.filter((b) => b.type === "text")
        .map((b) => b.text ?? "")
        .join(""),
      request.strings.map((s) => s.key),
      tokens,
      "Anthropic",
    );

    const tokensUsed =
      (result.usage?.input_tokens ?? 0) +
      (result.usage?.output_tokens ?? 0);

    return {
      translations,
      provider: this.name,
      model: this.model,
      tokensUsed,
    };
  }
}
