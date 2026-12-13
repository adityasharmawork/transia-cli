import type {
  AIProvider,
  TranslationRequest,
  TranslationResult,
} from "./provider.js";
import { buildPromptForRequest, explainUnavailableModel, parseReply, ResponseFormatError } from "./provider.js";
import { withRetry } from "../utils/retry.js";
import { logger } from "../utils/logger.js";

// grok-2 is retired; grok-4.3 by founder decision (2026-12-13): $1.25/$2.50 per 1M tokens.
const DEFAULT_MODEL = "grok-4.3";
const API_URL = "https://api.x.ai/v1/chat/completions";

export class GrokProvider implements AIProvider {
  name = "grok";
  private apiKey: string;
  private model: string;
  private usingDefault: boolean;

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
      `Grok: Translating ${request.strings.length} strings to ${request.targetLocale} using ${this.model}`,
    );

    const result = await withRetry(
      (signal) =>
        fetch(API_URL, {
          signal,
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${this.apiKey}`,
          },
          body: JSON.stringify({
            model: this.model,
            messages: [
              { role: "system", content: system },
              { role: "user", content: user },
            ],
            response_format: { type: "json_object" },
            temperature: 0.3,
          }),
        }),
      async (response) => {
        const data = await response.json();
        return data as {
          choices: Array<{ message: { content: string }; finish_reason?: string }>;
          usage?: { total_tokens: number };
        };
      },
    ).catch((error: unknown) => {
      throw explainUnavailableModel(error, "Grok", this.model, this.usingDefault);
    });

    const choice = result.choices?.[0];
    const tokensUsed = result.usage?.total_tokens ?? 0;
    // Cut off at the output-token limit: the JSON is incomplete → split the batch.
    if (choice?.finish_reason === "length") {
      throw new ResponseFormatError("Grok reply was truncated (output token limit)", tokensUsed);
    }
    const translations = parseReply(
      choice?.message?.content,
      request.strings.map((s) => s.key),
      tokensUsed,
      "Grok",
    );

    return {
      translations,
      provider: this.name,
      model: this.model,
      tokensUsed,
    };
  }
}
