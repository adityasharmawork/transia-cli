import type {
  AIProvider,
  TranslationRequest,
  TranslationResult,
} from "./provider.js";
import { buildPromptForRequest, parseTranslationJson, ResponseFormatError } from "./provider.js";
import { withRetry } from "../utils/retry.js";
import { logger } from "../utils/logger.js";

const DEFAULT_MODEL = "gpt-4o-mini";
const API_URL = "https://api.openai.com/v1/chat/completions";

export class OpenAIProvider implements AIProvider {
  name = "openai";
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
      `OpenAI: Translating ${request.strings.length} strings to ${request.targetLocale} using ${this.model}`,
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
    );

    const choice = result.choices?.[0];
    // Cut off at the output-token limit: the JSON is incomplete → split the batch.
    if (choice?.finish_reason === "length") {
      throw new ResponseFormatError("OpenAI reply was truncated (output token limit)");
    }
    const content = choice?.message?.content;
    if (!content) {
      throw new ResponseFormatError("OpenAI returned an empty response");
    }
    const translations = new Map(Object.entries(parseTranslationJson(content)));

    return {
      translations,
      provider: this.name,
      model: this.model,
      tokensUsed: result.usage?.total_tokens ?? 0,
    };
  }
}
