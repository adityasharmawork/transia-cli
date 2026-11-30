import type {
  AIProvider,
  TranslationRequest,
  TranslationResult,
} from "./provider.js";
import { buildPromptForRequest, parseTranslationJson, ResponseFormatError } from "./provider.js";
import { withRetry } from "../utils/retry.js";
import { logger } from "../utils/logger.js";

const DEFAULT_MODEL = "claude-sonnet-4-5-20250929";
const API_URL = "https://api.anthropic.com/v1/messages";
/**
 * Room for a 50-string batch in verbose languages (4096 truncated real
 * batches); a truncated reply is still detected and the batch split (BT-7).
 */
const MAX_OUTPUT_TOKENS = 16000;

export class AnthropicProvider implements AIProvider {
  name = "anthropic";
  private apiKey: string;
  private model: string;

  constructor(apiKey: string, model?: string) {
    this.apiKey = apiKey;
    this.model = model ?? DEFAULT_MODEL;
  }

  destroy(): void {
    this.apiKey = "";
  }

  async translate(request: TranslationRequest): Promise<TranslationResult> {
    const { system, user } = buildPromptForRequest(request);

    logger.debug(
      `Anthropic: Translating ${request.strings.length} strings to ${request.targetLocale} using ${this.model}`,
    );

    const result = await withRetry(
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
            max_tokens: MAX_OUTPUT_TOKENS,
            system,
            messages: [{ role: "user", content: user }],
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

    if (result.stop_reason === "max_tokens") {
      throw new ResponseFormatError("Anthropic reply was truncated (max_tokens)");
    }
    const content = result.content
      ?.filter((b) => b.type === "text")
      .map((b) => b.text ?? "")
      .join("");
    if (!content) {
      throw new ResponseFormatError("Anthropic returned an empty response");
    }
    // Fences, a preamble or a trailing note are all tolerated (no greedy regex).
    const translations = new Map(Object.entries(parseTranslationJson(content)));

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
