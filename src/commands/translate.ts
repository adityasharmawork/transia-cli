import { readFileSync, existsSync } from "node:fs";
import { relative, resolve } from "node:path";
import { readCatalogs } from "../output/reader.js";
import { findLocaleArray } from "../setup/locale-sync.js";
import { glob } from "glob";
import ora from "ora";
import chalk from "chalk";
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
import { createEmptyState } from "../state/schema.js";
import { scanReferencedKeys } from "../parser/referenced-keys.js";
import { generateKey, hashString, isGeneratedKeyFor } from "../utils/crypto.js";
import { createProvider } from "../ai/provider.js";
import type { AIProvider } from "../ai/provider.js";
import { translateLocale, type EngineEntry, type LocaleOutcome } from "../translate/engine.js";
import { seedFromCatalogs } from "../translate/seed.js";
import { writeMergedCatalogs } from "../output/formats.js";
import { validateTranslation } from "../output/validator.js";
import { loadApiKey, clearKeys } from "../utils/keys.js";
import { loadProjectEnv } from "../utils/env.js";
import { logUsage } from "../api/client.js";
import { logger, redact } from "../utils/logger.js";
import { summarizeBatchFailures } from "../utils/translate-failures.js";
import { TransiaError, ExitCode } from "../utils/errors.js";
import { isValidLocale } from "../utils/locale.js";

interface TranslateOptions {
  target?: string;
  provider?: string;
  force?: boolean;
  prune?: boolean;
  dryRun?: boolean;
  verbose?: boolean;
}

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
  // --target: validated + canonicalized, and only CONFIGURED locales — a raw
  // value became a file path (`../../escaped` wrote outside the project) and a
  // case variant (es-mx vs es-MX) a duplicate catalog (audit C3-6).
  const targetLocales = options.target
    ? options.target
        .split(",")
        .map((l) => l.trim())
        .filter(Boolean)
        .map((l) => {
          if (!isValidLocale(l)) {
            throw new TransiaError(ExitCode.CONFIG_ERROR, `--target "${l}" isn't a valid locale tag (e.g. es, pt-BR, zh-Hant).`);
          }
          const canonical = Intl.getCanonicalLocales(l)[0];
          if (!config.targetLocales.includes(canonical)) {
            throw new TransiaError(
              ExitCode.CONFIG_ERROR,
              `--target "${l}" isn't one of targetLocales (${config.targetLocales.join(", ")}) — add it to transia.config.json first.`,
            );
          }
          return canonical;
        })
    : config.targetLocales;
  if (options.target !== undefined && targetLocales.length === 0) {
    throw new TransiaError(ExitCode.CONFIG_ERROR, `--target needs at least one locale (e.g. --target es,fr).`);
  }
  // `es,ES,es` is one locale.
  targetLocales.splice(0, targetLocales.length, ...new Set(targetLocales));
  const providerName = options.provider ?? config.provider.name;

  // Locales added to the config after setup must also be wired into the app
  // (i18n/locales or i18n/routing) — otherwise they're translated but never
  // served (audit C3-10). `transia setup` updates those lists in place.
  for (const base of ["locales", "routing"]) {
    for (const ext of ["ts", "js", "mjs", "tsx", "jsx"]) {
      const path = resolve(projectRoot, "i18n", `${base}.${ext}`);
      if (!existsSync(path)) continue;
      const wired = findLocaleArray(readFileSync(path, "utf-8"))?.values;
      const missing = wired ? [config.sourceLocale, ...config.targetLocales].filter((l) => !wired.includes(l)) : [];
      if (missing.length > 0) {
        logger.warn(
          `i18n/${base}.${ext} doesn't list ${missing.join(", ")} — run \`transia setup\` to wire ${missing.length === 1 ? "it" : "them"} into your app.`,
        );
      }
    }
  }

  // Load API key (skip for dry-run and managed provider)
  let apiKey = "";
  if (!options.dryRun && providerName !== "managed") {
    // A custom apiKeyEnv belongs to the CONFIGURED provider only: `--provider X`
    // must never send that key to X's host (audit C3-2).
    // (With provider "auto" the env var isn't tied to one provider; the key's own
    // prefix is then checked against the override.)
    const apiKeyEnv =
      providerName === config.provider.name || config.provider.name === "auto"
        ? config.provider.apiKeyEnv
        : undefined;
    apiKey = loadApiKey(projectRoot, providerName, apiKeyEnv, config.providerPriority);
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

    // Strings already APPLIED (the source now calls t("key")) are still live: a
    // locale added after apply must get them too. Extraction can't see them, so
    // recover each referenced Transia key's ENGLISH from the source catalog —
    // after apply that is the only place the copy lives, and the user may have
    // edited it there — falling back to state only when the catalog lacks the
    // key. Accepted only when the key is provably generateKey(original) (R11).
    let referencedAll: Set<string> | null = null;
    {
      const fromState = new Map<string, { original: string; context: string | null; source: string }>();
      try {
        for (const [hash, e] of Object.entries(loadState(projectRoot).strings)) {
          fromState.set(generateKey(e.original, hash), { original: e.original, context: e.context ?? null, source: e.sources[0] ?? "(applied)" });
        }
      } catch {
        // No/unreadable state (fresh clone): the source catalog covers it.
      }
      let sourceCatalog: Record<string, string> = {};
      try {
        sourceCatalog =
          readCatalogs(resolve(projectRoot, config.output.path), config.output.format, [config.sourceLocale]).get(config.sourceLocale) ?? {};
      } catch {
        // An unreadable catalog is reported where it's written.
      }
      // Nothing Transia generated could match: skip the project-wide scan.
      if (fromState.size > 0 || Object.keys(sourceCatalog).some((k) => isGeneratedKeyFor(k, sourceCatalog[k]))) {
        referencedAll = await scanReferencedKeys(projectRoot);
        let applied = 0;
        const edited: string[] = [];
        for (const key of referencedAll) {
          const english = sourceCatalog[key];
          const st = fromState.get(key);
          let original: string;
          if (english !== undefined) {
            if (!isGeneratedKeyFor(key, english)) {
              // English edited after apply: the key no longer represents this
              // text. Never translate the stale wording, never overwrite the edit.
              if (st) edited.push(key);
              continue;
            }
            original = english;
          } else if (st) {
            original = st.original;
          } else {
            continue;
          }
          const hash = hashString(original);
          if (generateKey(original, hash) !== key || allExtracted.has(hash)) continue;
          allExtracted.set(hash, { original, context: st?.context ?? null, source: st?.source ?? `(applied) ${key}` });
          applied++;
        }
        if (applied > 0) logger.debug(`Including ${applied} string(s) already applied in source (t("…") calls).`);
        if (edited.length > 0) {
          logger.warn(
            `${edited.length} applied string(s) were edited in ${config.output.path}/${config.sourceLocale}.json after apply ` +
              `(e.g. "${edited[0]}"): their keys no longer match the text, so Transia leaves them alone — not re-translated, ` +
              "not overwritten, and not added to new locales. Update the other locale files by hand for those.",
          );
        }
      }
    }

    if (allExtracted.size === 0) {
      logger.info("No translatable strings found in source files.");
      return;
    }

    // Older versions could ship a redaction placeholder as copy; applied keys stay
    // referenced, so say so instead of letting "[…_REDACTED]" keep rendering (A3-6).
    try {
      const source = readCatalogs(resolve(projectRoot, config.output.path), config.output.format, [config.sourceLocale]).get(
        config.sourceLocale,
      ) ?? {};
      const redacted = Object.keys(source).filter((k) => /_REDACTED\]/.test(source[k]));
      if (redacted.length > 0) {
        logger.warn(
          `${redacted.length} catalog entr${redacted.length === 1 ? "y" : "ies"} in ${config.output.path}/${config.sourceLocale}.json ` +
            `hold a "[…_REDACTED]" placeholder instead of real copy (e.g. "${redacted[0]}"). ` +
            "Restore the original text in your source and catalogs.",
        );
      }
    } catch {
      // An unreadable catalog is reported where it's written.
    }

    // Step 3: Delta detection
    const state = options.force
      ? createEmptyState()
      : loadState(projectRoot);

    const delta = detectDelta(allExtracted, state);

    // --prune judges EVERY configured locale, even with --target: pruning only
    // the targeted ones removed a dead key from en.json, after which its copies
    // in the other locales could never be proven Transia's (audit C3-13).

    // Every string in source on THIS run: seeds the source catalog and scopes
    // --prune to Transia keys whose source string is gone (audit BT-3/BT-4).
    const live = new Map([...allExtracted].map(([hash, s]) => [hash, s.original]));
    // A file that failed to parse contributed no strings, so pruning now would
    // delete all of its translations. Refuse for this run (R2a review).
    const prune = !!options.prune && parseErrors === 0;
    // With --prune, every configured locale that HAS a catalog is pruned too —
    // never creating one for a locale that was never translated (R13a review).
    const catalogFile = (l: string) =>
      config.output.format === "next-intl"
        ? resolve(projectRoot, config.output.path, `${l}.json`)
        : resolve(projectRoot, config.output.path, l, "translation.json");
    const catalogLocales = (): string[] =>
      prune
        ? [...new Set([...targetLocales, ...config.targetLocales.filter((l) => existsSync(catalogFile(l)))])]
        : targetLocales;
    // A malformed catalog must fail BEFORE the provider is paid, not at the
    // final write (R13a review): read every catalog this run will merge into.
    readCatalogs(resolve(projectRoot, config.output.path), config.output.format, [config.sourceLocale, ...catalogLocales()]);
    if (options.prune && !prune) {
      logger.warn(
        `--prune skipped: ${parseErrors} file(s) could not be parsed, so their strings can't be told apart from removed ones. Fix the parse errors and re-run:\n  ` +
          parseErrorMessages.slice(0, 5).join("\n  "),
      );
    }
    // Keys still referenced ANYWHERE in the project's code (applied t("key")
    // calls, key arrays, custom hooks in .ts files outside include, …): not
    // extracted, but live — --prune must keep them (R2a re-review).
    const referencedKeys = prune ? (referencedAll ?? (await scanReferencedKeys(projectRoot))) : new Set<string>();
    // Drop removed strings from state only AFTER the catalogs were written, so
    // an aborted run can't persist a pruned state without the matching catalogs.
    const pruneStateAndSave = (): void => {
      if (!prune) return;
      const removed = pruneRemovedStrings(state, new Set(allExtracted.keys()), referencedKeys);
      if (removed > 0) logger.info(`Pruned ${removed} string(s) no longer in source.`);
      saveState(projectRoot, state);
    };

    void delta; // detectDelta refreshes sources/context on state entries in place

    const validateFor = (original: string, value: string, locale: string, source?: string) =>
      validateTranslation(
        source ?? "catalog", // file:line — readable in warnings (was the 64-hex hash)
        original,
        value,
        locale, // enables per-locale ICU plural-category checks
        config.output.format, // next-intl → validated with the runtime ICU parser
        { quiet: source === undefined }, // re-checking a committed catalog value: no noise
      );

    // BT-8: state is git-ignored, so a fresh clone / CI starts empty. Reuse what
    // the committed catalogs already hold instead of paying to re-translate it.
    const seed = options.force
      ? { adopted: 0, replace: new Map<string, Set<string>>() }
      : seedFromCatalogs(projectRoot, config, state, allExtracted, targetLocales, (original, value, locale) =>
          validateFor(original, value, locale).valid,
        );
    const seeded = seed.adopted;
    if (seeded > 0) {
      logger.info(`Reused ${seeded} translation(s) already in ${config.output.path}/ — no API cost.`);
    }

    // BT-8: each locale gets only the strings IT is missing (not the union).
    const work = new Map<string, EngineEntry[]>();
    const needed = new Set<string>();
    for (const locale of targetLocales) {
      const entries: EngineEntry[] = [];
      for (const [hash, str] of allExtracted) {
        if (state.strings[hash]?.translations[locale]) continue;
        entries.push({ hash, original: str.original, context: str.context, source: str.source });
        needed.add(hash);
      }
      if (entries.length > 0) work.set(locale, entries);
    }
    const totalPairs = [...work.values()].reduce((n, e) => n + e.length, 0);

    if (totalPairs === 0) {
      logger.info(
        chalk.green("All strings are already translated. Nothing to do."),
      );
      if (options.dryRun) return; // a dry run never writes (or prunes) anything
      if (process.exitCode === ExitCode.PARTIAL_ERROR) process.exitCode = undefined; // nothing left over now
      if (seeded > 0) saveState(projectRoot, state);
      // Merge current state into the existing catalogs (non-destructive).
      const written = writeMergedCatalogs(projectRoot, state, config, catalogLocales(), {
        force: !!options.force,
        prune,
        live,
        referenced: referencedKeys,
        overwrite: seed.replace,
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
      for (const hash of needed) {
        const str = allExtracted.get(hash)!;
        count++;
        if (count > 20) {
          console.log(chalk.dim(`  ... and ${needed.size - 20} more`));
          break;
        }
        console.log(`  ${chalk.cyan(str.source)}: "${str.original}"`);
      }
      console.log("");
      const perLocale = [...work].map(([l, e]) => `${l}: ${e.length}`).join(", ");
      console.log(`Total: ${totalPairs} translations (${perLocale})`);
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

    const outcomes = new Map<string, LocaleOutcome & { total: number }>();

    for (const [locale, entries] of work) {
      const localeSpinner = ora(`Translating to ${chalk.bold(locale)}...`).start();
      const outcome = await translateLocale(
        p,
        entries,
        {
          sourceLocale: config.sourceLocale,
          targetLocale: locale,
          glossary: config.translation?.glossary?.[locale],
          doNotTranslate: config.translation?.doNotTranslate,
          formality: config.translation?.formality,
          format: config.output.format,
        },
        {
          validate: (entry, value) => validateFor(entry.original, value, locale, entry.source),
          onTranslated: (entry, value) => {
            mergeTranslations(state, entry.hash, allExtracted.get(entry.hash)!, locale, value, p.name);
          },
          onBatchDone: (done, total) => {
            localeSpinner.text = `Translating to ${chalk.bold(locale)}... [${done}/${total} batches]`;
            if (done % 5 === 0) saveState(projectRoot, state); // checkpoint paid work
          },
        },
      );
      saveState(projectRoot, state);
      outcomes.set(locale, { ...outcome, total: entries.length });

      // E2-11: the per-locale line tells the truth.
      const ok = outcome.translated.length;
      const problems = [
        outcome.failed > 0 ? `${outcome.failed} failed` : "",
        outcome.rejected.length > 0 ? `${outcome.rejected.length} rejected` : "",
        outcome.dropped.length > 0 ? `${outcome.dropped.length} not returned` : "",
      ].filter(Boolean);
      if (ok === entries.length) localeSpinner.succeed(`Translated ${ok} string(s) to ${chalk.bold(locale)}`);
      else if (ok === 0) localeSpinner.fail(`${chalk.bold(locale)}: ${ok}/${entries.length} translated (${problems.join(", ")})`);
      else localeSpinner.warn(`${chalk.bold(locale)}: ${ok}/${entries.length} translated (${problems.join(", ")})`);

      for (const r of outcome.rejected) {
        // Surface the failure instead of silently dropping it; the string stays
        // untranslated and is retried on the next run.
        logger.warn(`Rejected ${locale} translation for ${r.source} — ${r.reason}`);
      }
      if (outcome.dropped.length > 0) {
        logger.warn(
          `${locale}: the model left out ${outcome.dropped.length} string(s), even when asked again: ` +
            outcome.dropped.slice(0, 5).join(", ") +
            (outcome.dropped.length > 5 ? ", …" : ""),
        );
      }
    }

    // Step 5: Write output files (merge into existing catalogs, non-destructive)
    const outputSpinner = ora("Writing translation files...").start();

    const written = writeMergedCatalogs(projectRoot, state, config, catalogLocales(), {
      force: !!options.force,
      prune,
      live,
      referenced: referencedKeys,
      overwrite: seed.replace, // committed values the validator rejected → replaced
    });
    pruneStateAndSave();

    outputSpinner.succeed(
      `Wrote ${written} translation files in ${config.output.path}/`,
    );

    // Summary
    const all = [...outcomes.values()];
    const translatedPairs = all.reduce((n, o) => n + o.translated.length, 0);
    const failed = all.reduce((n, o) => n + o.failed, 0);
    const rejected = all.reduce((n, o) => n + o.rejected.length, 0);
    const dropped = all.reduce((n, o) => n + o.dropped.length, 0);
    const tokens = all.reduce((n, o) => n + o.tokens, 0);
    const leftOver = totalPairs - translatedPairs;

    console.log("");
    if (leftOver === 0) console.log(chalk.green.bold("  Translation complete!"));
    else if (translatedPairs === 0) console.log(chalk.red.bold("  Translation failed — nothing was translated."));
    else console.log(chalk.yellow.bold("  Translation finished with problems."));
    console.log("");
    console.log(
      `  ${chalk.dim("Strings translated:")} ${translatedPairs} of ${totalPairs}` +
        (seeded > 0 ? chalk.dim(` (+${seeded} reused from catalogs)`) : ""),
    );
    console.log(
      `  ${chalk.dim("Target locales:")}     ${targetLocales.join(", ")}`,
    );
    console.log(
      `  ${chalk.dim("Provider:")}           ${providerName}`,
    );
    console.log(
      `  ${chalk.dim("Tokens used:")}        ${tokens.toLocaleString()}`,
    );
    if (failed > 0) {
      console.log(chalk.yellow(`  ${failed} string(s) failed to translate. Run again to retry.`));
      const reasons = redact(summarizeBatchFailures(all.flatMap((o) => o.errors)));
      if (reasons) {
        console.log(chalk.yellow("  Reasons:"));
        for (const line of reasons.split("\n")) {
          console.log(chalk.dim(`    ${line}`));
        }
      }
    }
    if (rejected > 0) {
      console.log(
        chalk.yellow(
          `  ${rejected} translation(s) rejected by validation (placeholder/brace issues) and left untranslated. Run again to retry.`,
        ),
      );
    }
    if (dropped > 0) {
      console.log(
        chalk.yellow(`  ${dropped} string(s) not returned by the model and left untranslated. Run again to retry.`),
      );
    }
    console.log("");

    // Anything left untranslated is a partial run — scripts and CI must see it.
    if (leftOver > 0) {
      process.exitCode = ExitCode.PARTIAL_ERROR;
    } else if (process.exitCode === ExitCode.PARTIAL_ERROR) {
      process.exitCode = undefined; // an earlier pass (smart mode) left it; this one finished
    }

    // Usage (best-effort): one report per locale with THAT locale's numbers (BT-6).
    // The server attributes a log to a project only via its API key (written to
    // .env.local by init, loaded with the provider keys) — without it, it's dropped.
    // Managed mode: the server already recorded (and bills) this usage when it
    // translated — logging it again double-counts the quota (audit C3-1).
    for (const [locale, o] of providerName === "managed" ? [] : outcomes) {
      if (o.translated.length === 0 && o.tokens === 0) continue; // nothing spent
      await logUsage({
        projectApiKey: process.env.TRANSIA_PROJECT_API_KEY || undefined,
        stringsTranslated: o.translated.length,
        tokensUsed: o.tokens,
        provider: p.name, // the provider that actually translated (never "auto") (C3-15)
        locale,
      });
    }
  } finally {
    provider?.destroy();
    clearKeys();
  }
}
