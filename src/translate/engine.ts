import pLimit from "p-limit";
import { ResponseFormatError, type AIProvider, type TranslationRequest } from "../ai/provider.js";
import { TransiaError, ExitCode } from "../utils/errors.js";
import { logger } from "../utils/logger.js";

/** One string to translate into one locale. */
export interface EngineEntry {
  hash: string;
  original: string;
  context: string | null;
  /** `file:line` — what the user sees in reports. */
  source: string;
}

export interface Validation {
  valid: boolean;
  errors: string[];
  warnings: string[];
}

/** Everything that happened to one locale — so nothing is ever lost silently (BT-2, E2-11). */
export interface LocaleOutcome {
  translated: Array<{ hash: string; value: string }>;
  /** Translations the validator refused (broken placeholders/tags). */
  rejected: Array<{ source: string; reason: string }>;
  /** Strings the model never returned, even when asked again on their own. */
  dropped: string[];
  /** Strings whose request failed (network / provider error after retries). */
  failed: number;
  /** Failure reasons, for the summary. */
  errors: string[];
  tokens: number;
}

export interface TranslateLocaleOptions {
  validate: (entry: EngineEntry, value: string) => Validation;
  batchSize?: number;
  concurrency?: number;
  /** Called after each top-level batch settles (progress). */
  onBatchDone?: (done: number, total: number) => void;
  /** Called for each accepted translation as it arrives (so a crash keeps paid work). */
  onTranslated?: (entry: EngineEntry, value: string) => void;
}

export const DEFAULT_BATCH_SIZE = 50;
/**
 * How many times a batch may be halved after malformed replies (50 → 25 → 13 → 7).
 * A model that answers in prose every time costs at most 1+2+4+8 requests per
 * batch, not ~99 (one per string).
 */
const MAX_SPLIT_DEPTH = 3;

/**
 * Translate `entries` into one locale.
 *
 * - The model sees short per-batch keys (`k1`…`kN`), not 64-hex hashes it can
 *   miscopy; results are mapped back by position.
 * - A key the model leaves out is asked for again ON ITS OWN, once; if it is
 *   still missing it is reported in `dropped` — never silently skipped (BT-2).
 * - A reply that is truncated, malformed or not JSON (ResponseFormatError) splits
 *   the batch in half and retries each half, down to single strings (BT-7).
 * - A transport/provider failure (already retried with backoff) fails that
 *   batch's strings with the reason; an auth error stops the whole run.
 */
export async function translateLocale(
  provider: AIProvider,
  entries: EngineEntry[],
  base: Omit<TranslationRequest, "strings">,
  opts: TranslateLocaleOptions,
): Promise<LocaleOutcome> {
  const out: LocaleOutcome = { translated: [], rejected: [], dropped: [], failed: 0, errors: [], tokens: 0 };
  const batchSize = opts.batchSize ?? DEFAULT_BATCH_SIZE;

  const run = async (batch: EngineEntry[], askedAgain: boolean, depth = 0): Promise<void> => {
    const keyed = batch.map((e, i) => ({ key: `k${i + 1}`, entry: e }));
    let translations: Map<string, string>;
    try {
      const result = await provider.translate({
        ...base,
        strings: keyed.map(({ key, entry }) => ({ key, original: entry.original, context: entry.context })),
      });
      out.tokens += result.tokensUsed;
      translations = result.translations;
    } catch (error) {
      // Auth / config errors (bad key, rejected project key) fail every batch the
      // same way: stop now instead of sending — and failing — all of them.
      if (error instanceof TransiaError && (error.code === ExitCode.AUTH_ERROR || error.code === ExitCode.CONFIG_ERROR)) {
        throw error;
      }
      // A malformed reply still cost tokens (often the most: a truncated one).
      if (error instanceof ResponseFormatError) out.tokens += error.tokensUsed;
      if (error instanceof ResponseFormatError && batch.length > 1 && depth < MAX_SPLIT_DEPTH) {
        logger.debug(`${base.targetLocale}: ${error.message} — splitting a batch of ${batch.length}`);
        const mid = Math.ceil(batch.length / 2);
        await run(batch.slice(0, mid), askedAgain, depth + 1);
        await run(batch.slice(mid), askedAgain, depth + 1);
        return;
      }
      out.failed += batch.length;
      out.errors.push(error instanceof Error ? error.message : String(error));
      return;
    }

    const missing: EngineEntry[] = [];
    for (const { key, entry } of keyed) {
      const value = translations.get(key);
      if (value === undefined) {
        missing.push(entry);
        continue;
      }
      const v = opts.validate(entry, value);
      if (v.valid) {
        out.translated.push({ hash: entry.hash, value });
        opts.onTranslated?.(entry, value);
      }
      else out.rejected.push({ source: entry.source, reason: v.errors.join("; ") });
    }
    if (missing.length === 0) return;
    if (!askedAgain) {
      logger.debug(`${base.targetLocale}: the model left out ${missing.length} string(s) — asking again`);
      await run(missing, true, depth);
      return;
    }
    out.dropped.push(...missing.map((e) => e.source));
  };

  const batches: EngineEntry[][] = [];
  for (let i = 0; i < entries.length; i += batchSize) batches.push(entries.slice(i, i + batchSize));
  const limit = pLimit(opts.concurrency ?? 3);
  let done = 0;
  await Promise.all(
    batches.map((batch) =>
      limit(async () => {
        await run(batch, false);
        opts.onBatchDone?.(++done, batches.length);
      }),
    ),
  );
  return out;
}
