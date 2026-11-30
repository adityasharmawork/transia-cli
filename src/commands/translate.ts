import { readFileSync } from "node:fs";
import { relative } from "node:path";
import { glob } from "glob";
import ora from "ora";
import chalk from "chalk";
import pLimit from "p-limit";
import {
  loadConfig,
  loadState,
  saveState,
  detectDelta,
  pruneRemovedStrings,
  mergeTranslations,
  type ExtractedString as StateExtractedString,
} from "../state/manager.js";
import { extractStringsFromSource } from "../parser/extractor.js";
import { scanReferencedKeys } from "../parser/referenced-keys.js";
import { createProvider } from "../ai/provider.js";
import type { AIProvider, TranslationRequest } from "../ai/provider.js";
import { writeMergedCatalogs } from "../output/formats.js";
import { validateTranslation } from "../output/validator.js";
import { loadApiKey, clearKeys } from "../utils/keys.js";
import { loadProjectEnv } from "../utils/env.js";
import { logUsage } from "../api/client.js";
import { logger, redact } from "../utils/logger.js";
import { summarizeBatchFailures } from "../utils/translate-failures.js";
import { TransiaError, ExitCode } from "../utils/errors.js";

interface TranslateOptions {
  target?: string;
  provider?: string;
  force?: boolean;
  prune?: boolean;
  dryRun?: boolean;
  verbose?: boolean;
}

const BATCH_SIZE = 50;

export async function translateCommand(
  projectRoot: string,
  options: TranslateOptions,
): Promise<void> {
  // Set log level
  if (options.verbose) {
    logger.setLevel("debug");
  }

  // Load config
  const config = loadConfig(projectRoot);
  const targetLocales = options.target
    ? options.target.split(",").map((l) => l.trim())
    : config.targetLocales;
  const providerName = options.provider ?? config.provider.name;

  // Load API key (skip for dry-run and managed provider)
  let apiKey = "";
  if (!options.dryRun && providerName !== "managed") {
    apiKey = loadApiKey(projectRoot, providerName, config.provider.apiKeyEnv, config.providerPriority);
  } else if (!options.dryRun && providerName === "managed") {
    // Managed mode reads TRANSIA_PROJECT_API_KEY from the environment, so the
    // project's .env.local/.env (where `init` writes that key) must be loaded.
    loadProjectEnv(projectRoot);
  }

  let provider: AIProvider | null = null;

  try {
    // Step 1: Discover files
    const spinner = ora("Discovering source files...").start();

    const files: string[] = [];
    for (const pattern of config.include) {
      const matched = await glob(pattern, {
        cwd: projectRoot,
        ignore: config.exclude,
        absolute: true,
      });
      files.push(...matched);
    }
    // Deduplicate
    const uniqueFiles = [...new Set(files)];

    spinner.succeed(`Found ${uniqueFiles.length} source files`);

    if (uniqueFiles.length === 0) {
      logger.warn(
        "No source files found. Check the 'include' patterns in transia.config.json",
      );
      return;
    }

    // Step 2: Extract strings
    const extractSpinner = ora("Extracting translatable strings...").start();

    const allExtracted = new Map<string, StateExtractedString>();
    let parseErrors = 0;
    const parseErrorMessages: string[] = [];

    for (const file of uniqueFiles) {
      const source = readFileSync(file, "utf-8");
      const relativePath = relative(projectRoot, file);
      const nextIntl = config.output.format === "next-intl";
      const result = extractStringsFromSource(
        source,
        relativePath,
        config.apply?.excludeAttributes ?? [],
        {
          richText: nextIntl, // rich text + ICU plurals are next-intl only
          plural: nextIntl,
          icu: nextIntl, // ICU escaping is next-intl only
          includeAttributes: config.apply?.includeAttributes ?? [],
        },
      );

      if (result.errors.length > 0) {
        parseErrors += result.errors.length;
        parseErrorMessages.push(...result.errors);
      }

      for (const str of result.strings) {
        allExtracted.set(str.hash, {
          original: str.original,
          context: str.context,
          source: str.source,
        });
      }
    }

    extractSpinner.succeed(
      `Extracted ${allExtracted.size} unique translatable strings` +
        (parseErrors > 0
          ? chalk.yellow(` (${parseErrors} parse warnings)`)
          : ""),
    );

    if (allExtracted.size === 0) {
      logger.info("No translatable strings found in source files.");
      return;
    }

    // Step 3: Delta detection
    const state = options.force
      ? { version: 1, lastRun: new Date().toISOString(), strings: {} as any }
      : loadState(projectRoot);

    const delta = detectDelta(allExtracted, state);

    // Every string in source on THIS run: seeds the source catalog and scopes
    // --prune to Transia keys whose source string is gone (audit BT-3/BT-4).
    const live = new Map([...allExtracted].map(([hash, s]) => [hash, s.original]));
    // A file that failed to parse contributed no strings, so pruning now would
    // delete all of its translations. Refuse for this run (R2a review).
    const prune = !!options.prune && parseErrors === 0;
    if (options.prune && !prune) {
      logger.warn(
        `--prune skipped: ${parseErrors} file(s) could not be parsed, so their strings can't be told apart from removed ones. Fix the parse errors and re-run:\n  ` +
          parseErrorMessages.slice(0, 5).join("\n  "),
      );
    }
    // Keys still referenced ANYWHERE in the project's code (applied t("key")
    // calls, key arrays, custom hooks in .ts files outside include, …): not
    // extracted, but live — --prune must keep them (R2a re-review).
    const referencedKeys = prune ? await scanReferencedKeys(projectRoot) : new Set<string>();
    // Drop removed strings from state only AFTER the catalogs were written, so
    // an aborted run can't persist a pruned state without the matching catalogs.
    const pruneStateAndSave = (): void => {
      if (!prune) return;
      const removed = pruneRemovedStrings(state, new Set(allExtracted.keys()), referencedKeys);
      if (removed > 0) logger.info(`Pruned ${removed} string(s) no longer in source.`);
      saveState(projectRoot, state);
    };

    const stringsToTranslate = new Map([...delta.newStrings]);

    // For each target locale, also check for missing translations
    for (const locale of targetLocales) {
      for (const [hash, _entry] of allExtracted) {
        if (stringsToTranslate.has(hash)) continue;
        const existing = state.strings[hash];
        if (existing && !existing.translations[locale]) {
          stringsToTranslate.set(hash, allExtracted.get(hash)!);
        }
      }
    }

    if (stringsToTranslate.size === 0) {
      logger.info(
        chalk.green("All strings are already translated. Nothing to do."),
      );
      if (options.dryRun) return; // a dry run never writes (or prunes) anything
      // Merge current state into the existing catalogs (non-destructive).
      const written = writeMergedCatalogs(projectRoot, state, config, targetLocales, {
        force: !!options.force,
        prune,
        live,
        referenced: referencedKeys,
      });
      pruneStateAndSave();
      logger.info(
        chalk.green(
          `Wrote ${written} translation files in ${config.output.path}/`,
        ),
      );
      return;
    }

    // Dry run
    if (options.dryRun) {
      console.log("");
      console.log(chalk.bold("Dry run — strings to translate:"));
      console.log("");
      let count = 0;
      for (const [hash, str] of stringsToTranslate) {
        count++;
        if (count > 20) {
          console.log(
            chalk.dim(`  ... and ${stringsToTranslate.size - 20} more`),
          );
          break;
        }
        console.log(`  ${chalk.cyan(str.source)}: "${str.original}"`);
      }
      console.log("");
      console.log(
        `Total: ${stringsToTranslate.size} strings × ${targetLocales.length} locales = ${stringsToTranslate.size * targetLocales.length} translations`,
      );
      console.log(
        `Provider: ${providerName} (${config.provider.model ?? "default model"})`,
      );
      return;
    }

    // Step 4: Translate
    const p = createProvider(
      providerName,
      apiKey,
      config.provider.model,
      projectRoot,
    );
    provider = p;

    // Prepare batches
    const stringsList = Array.from(stringsToTranslate.entries());
    const batches: Array<
      Array<[string, StateExtractedString]>
    > = [];
    for (let i = 0; i < stringsList.length; i += BATCH_SIZE) {
      batches.push(stringsList.slice(i, i + BATCH_SIZE));
    }

    let totalTranslated = 0;
    let totalTokens = 0;
    let failedBatches = 0;
    let validationFailures = 0;
    const batchErrorMessages: string[] = [];

    const limit = pLimit(3);

    for (const locale of targetLocales) {
      const localeSpinner = ora(
        `Translating to ${chalk.bold(locale)}... [0/${batches.length} batches]`,
      ).start();

      let batchesDone = 0;

      const batchPromises = batches.map((batch, batchIndex) =>
        limit(async () => {
          const request: TranslationRequest = {
            strings: batch.map(([hash, str]) => ({
              key: hash,
              original: str.original,
              context: str.context,
            })),
            sourceLocale: config.sourceLocale,
            targetLocale: locale,
            glossary: config.translation?.glossary?.[locale],
            doNotTranslate: config.translation?.doNotTranslate,
            formality: config.translation?.formality,
            format: config.output.format,
          };

          try {
            const result = await p.translate(request);

            // Validate and merge translations
            for (const [hash, str] of batch) {
              const translated = result.translations.get(hash);
              if (translated) {
                const validation = validateTranslation(
                  str.source, // file:line — readable in warnings (was the 64-hex hash)
                  str.original,
                  translated,
                  locale, // enables per-locale ICU plural-category checks
                  config.output.format, // next-intl → validated with the runtime ICU parser
                );
                if (validation.valid) {
                  mergeTranslations(
                    state,
                    hash,
                    str,
                    locale,
                    translated,
                    p.name,
                  );
                  totalTranslated++;
                } else {
                  // Surface the failure instead of silently dropping it; the
                  // string stays untranslated and is retried on the next run.
                  validationFailures++;
                  logger.warn(
                    `Rejected ${locale} translation for ${str.source} — ${validation.errors.join("; ")}`,
                  );
                }
              }
            }

            totalTokens += result.tokensUsed;
          } catch (error) {
            failedBatches++;
            const msg =
              error instanceof Error ? error.message : String(error);
            batchErrorMessages.push(msg);
            logger.debug(
              `Batch ${batchIndex + 1} failed for ${locale}: ${msg}`,
            );

            // Re-throw auth errors
            if (error instanceof TransiaError && error.code === ExitCode.AUTH_ERROR) {
              throw error;
            }
          }

          batchesDone++;
          localeSpinner.text = `Translating to ${chalk.bold(locale)}... [${batchesDone}/${batches.length} batches]`;

          // Checkpoint: save state periodically
          if (batchesDone % 5 === 0) {
            saveState(projectRoot, state);
          }
        }),
      );

      await Promise.all(batchPromises);

      // Save state after each locale
      saveState(projectRoot, state);

      localeSpinner.succeed(
        `Translated to ${chalk.bold(locale)} [${batches.length} batches]`,
      );
    }

    // Step 5: Write output files (merge into existing catalogs, non-destructive)
    const outputSpinner = ora("Writing translation files...").start();

    const written = writeMergedCatalogs(projectRoot, state, config, targetLocales, {
      force: !!options.force,
      prune,
      live,
      referenced: referencedKeys,
    });
    pruneStateAndSave();

    outputSpinner.succeed(
      `Wrote ${written} translation files in ${config.output.path}/`,
    );

    // Summary
    console.log("");
    console.log(chalk.green.bold("  Translation complete!"));
    console.log("");
    console.log(
      `  ${chalk.dim("Strings translated:")} ${totalTranslated}`,
    );
    console.log(
      `  ${chalk.dim("Target locales:")}     ${targetLocales.join(", ")}`,
    );
    console.log(
      `  ${chalk.dim("Provider:")}           ${providerName}`,
    );
    console.log(
      `  ${chalk.dim("Tokens used:")}        ${totalTokens.toLocaleString()}`,
    );
    if (failedBatches > 0) {
      console.log(
        chalk.yellow(
          `  ${failedBatches} batch(es) failed. Run again to retry.`,
        ),
      );
      const reasons = redact(summarizeBatchFailures(batchErrorMessages));
      if (reasons) {
        console.log(chalk.yellow("  Reasons:"));
        for (const line of reasons.split("\n")) {
          console.log(chalk.dim(`    ${line}`));
        }
      }
    }
    if (validationFailures > 0) {
      console.log(
        chalk.yellow(
          `  ${validationFailures} translation(s) rejected by validation (placeholder/brace issues) and left untranslated. Run again to retry.`,
        ),
      );
    }
    console.log("");

    if (failedBatches > 0) {
      process.exitCode = ExitCode.PARTIAL_ERROR;
    }

    // H5: Log usage to server (best-effort)
    if (totalTranslated > 0) {
      for (const locale of targetLocales) {
        await logUsage({
          stringsTranslated: totalTranslated,
          tokensUsed: totalTokens,
          provider: providerName,
          locale,
        });
      }
    }
  } finally {
    provider?.destroy();
    clearKeys();
  }
}
