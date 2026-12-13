import type {
  AIProvider,
  TranslationRequest,
  TranslationResult,
} from "./provider.js";
import { buildPromptForRequest, explainUnavailableModel, parseReply, ResponseFormatError } from "./provider.js";
import { withRetry } from "../utils/retry.js";
import { logger } from "../utils/logger.js";

export const DEFAULT_MODEL = "gemini-flash-latest";

function getApiUrl(model: string): string {
  return `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`;
}

export class GeminiProvider implements AIProvider {
  name = "gemini";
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
      `Gemini: Translating ${request.strings.length} strings to ${request.targetLocale} using ${this.model}`,
    );

    const url = getApiUrl(this.model);

    const result = await withRetry(
      (signal) =>
        fetch(url, {
          signal,
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "x-goog-api-key": this.apiKey,
          },
          body: JSON.stringify({
            system_instruction: {
              parts: [{ text: system }],
            },
            contents: [
              {
                parts: [{ text: user }],
              },
            ],
            generationConfig: {
              responseMimeType: "application/json",
              temperature: 0.3,
            },
          }),
        }),
      async (response) => {
        const data = await response.json();
        return data as {
          candidates?: Array<{
            content?: { parts?: Array<{ text?: string }> };
            finishReason?: string;
          }>;
          usageMetadata?: {
            totalTokenCount?: number;
          };
        };
      },
    ).catch((error: unknown) => {
      throw explainUnavailableModel(error, "Gemini", this.model, this.usingDefault);
    });

    const candidate = result.candidates?.[0];
    const tokensUsed = result.usageMetadata?.totalTokenCount ?? 0;
    // Cut off at the output-token limit: the JSON is incomplete → split the batch.
    if (candidate?.finishReason === "MAX_TOKENS") {
      throw new ResponseFormatError("Gemini reply was truncated (output token limit)", tokensUsed);
    }
    const translations = parseReply(
      candidate?.content?.parts?.map((p) => p.text ?? "").join(""),
      request.strings.map((s) => s.key),
      tokensUsed,
      "Gemini",
    );

    return {
      translations,
      provider: this.name,
      model: this.model,
      tokensUsed,
    };
  }
}
