import { existsSync, unlinkSync, readdirSync, rmdirSync, lstatSync, realpathSync } from "node:fs";
import { join, resolve } from "node:path";
import chalk from "chalk";
import { loadConfig } from "../state/manager.js";
import { logger } from "../utils/logger.js";
import { isInsideProject } from "../utils/paths.js";
import { TransiaError, ExitCode } from "../utils/errors.js";

interface ResetOptions {
  confirm?: boolean;
  output?: boolean;
}

/**
 * Remove the locale files Transia generates (`<l>.json` for next-intl,
 * `<l>/translation.json` for i18next), then any directory left EMPTY by that.
 * Anything else in the output directory is left alone. Returns files deleted.
 */
function deleteLocaleFiles(
  outputDir: string,
  format: "next-intl" | "i18next",
  locales: string[],
): number {
  let deleted = 0;
  // Nothing written yet (fresh project) or already reset: nothing to delete —
  // and realpathSync below would throw (R13a review).
  if (!existsSync(outputDir)) return 0;
  const removeIfEmpty = (dir: string): void => {
    if (existsSync(dir) && lstatSync(dir).isDirectory() && readdirSync(dir).length === 0) rmdirSync(dir);
  };
  // Every file must REALLY live in the output dir: an i18next locale folder (or
  // a file) can itself be a symlink pointing outside the project (audit C3-14).
  const realOut = realpathSync(outputDir);
  for (const locale of locales) {
    const file =
      format === "next-intl"
        ? join(outputDir, `${locale}.json`)
        : join(outputDir, locale, "translation.json");
    if (existsSync(file)) {
      const linked =
        lstatSync(file).isSymbolicLink() ||
        (format === "i18next" && lstatSync(join(outputDir, locale)).isSymbolicLink()) ||
        !isInsideProject(realOut, realpathSync(file));
      if (linked) {
        logger.warn(`Left ${file} alone: it is (or sits in) a symlink that may point outside the project.`);
        continue;
      }
      unlinkSync(file);
      deleted++;
    }
    if (format === "i18next") removeIfEmpty(join(outputDir, locale));
  }
  removeIfEmpty(outputDir);
  return deleted;
}

/**
 * True only for a tag that is a real language (fr, pt-BR, zh-Hant) — not an
 * ordinary file name like api/app/ui/nav, which would invite deleting real
 * message files (R2b re-review).
 */
function isRealLocaleTag(tag: string): boolean {
  try {
    const [canonical] = Intl.getCanonicalLocales(tag);
    const lang = new Intl.Locale(canonical).language;
    // 3-letter language codes collide with ordinary words (nav = Navajo), so
    // only accept them with a region/script subtag (yue-HK).
    if (lang.length !== 2 && !canonical.includes("-")) return false;
    const name = new Intl.DisplayNames(["en"], { type: "language", fallback: "none" }).of(lang);
    return typeof name === "string" && name.length > 0;
  } catch {
    return false;
  }
}

export async function resetCommand(
  projectRoot: string,
  options: ResetOptions,
): Promise<void> {
  if (!options.confirm) {
    console.log("");
    console.log(
      chalk.yellow(
        "  This will delete the translation state file (.transia-state.json).",
      ),
    );
    if (options.output) {
      console.log(
        chalk.yellow(
          "  It will also delete all generated translation files.",
        ),
      );
    }
    console.log("");
    console.log(
      `  Run with ${chalk.cyan("--confirm")} to proceed.`,
    );
    console.log("");
    return;
  }

  // Validate the output directory BEFORE deleting anything, so a bad path
  // fails cleanly instead of after the state is already gone.
  let outputPlan: { dir: string; path: string; config: ReturnType<typeof loadConfig> } | null = null;
  if (options.output) {
    let config: ReturnType<typeof loadConfig> | null = null;
    try {
      config = loadConfig(projectRoot);
    } catch {
      // Config might not exist — nothing to delete.
    }
    if (config !== null) {
      const outputPath = config.output.path;
      // Safety: never delete the project root itself or anything outside it,
      // even if output.path is misconfigured as "." or "../something".
      if (!isInsideProject(projectRoot, outputPath)) {
        throw new TransiaError(
          ExitCode.CONFIG_ERROR,
          `Refusing to delete output path "${outputPath}": it must be a directory inside the project, not the project root (".") or a path outside it.`,
        );
      }
      const dir = resolve(projectRoot, outputPath);
      if (existsSync(dir)) {
        const st = lstatSync(dir);
        // A symlink can point outside the project; a file isn't an output dir.
        if (st.isSymbolicLink() || !st.isDirectory()) {
          throw new TransiaError(
            ExitCode.CONFIG_ERROR,
            `Refusing to delete translation files in "${outputPath}": it is ${st.isSymbolicLink() ? "a symlink" : "not a directory"}. Point output.path at a real directory inside the project.`,
          );
        }
        // A symlink in a PARENT segment (shared/ -> elsewhere) also escapes.
        const realRoot = realpathSync(projectRoot);
        if (!isInsideProject(realRoot, realpathSync(dir))) {
          throw new TransiaError(
            ExitCode.CONFIG_ERROR,
            `Refusing to delete translation files in "${outputPath}": it resolves (through a symlink) to a directory outside the project.`,
          );
        }
      }
      outputPlan = { dir, path: outputPath, config };
    }
  }

  // Delete state files
  const statePath = resolve(projectRoot, ".transia-state.json");
  const backupPath = resolve(projectRoot, ".transia-state.json.bak");

  if (existsSync(statePath)) {
    unlinkSync(statePath);
    logger.info("Deleted .transia-state.json");
  }

  if (existsSync(backupPath)) {
    unlinkSync(backupPath);
    logger.info("Deleted .transia-state.json.bak");
  }

  // Optionally delete output files.
  // Audit BS-9: delete ONLY the locale files Transia writes — never the whole
  // directory, which may be a misconfigured "src" or hold hand-written files.
  if (outputPlan) {
    const { dir, path, config } = outputPlan;
    const deleted = deleteLocaleFiles(dir, config.output.format, [
      config.sourceLocale,
      ...config.targetLocales,
    ]);
    if (deleted > 0) logger.info(`Deleted ${deleted} translation file(s) in ${path}/`);
    // Locales dropped from the config aren't deleted (we can't be sure they're
    // ours) — but say so instead of leaving them silently.
    if (existsSync(dir)) {
      const configured = new Set([config.sourceLocale, ...config.targetLocales]);
      const leftovers = readdirSync(dir).filter((n) => {
        const tag =
          config.output.format === "next-intl"
            ? n.endsWith(".json") ? n.slice(0, -5) : null
            : existsSync(join(dir, n, "translation.json")) ? n : null;
        // A configured locale left because it's a symlink was already reported.
        return tag !== null && !configured.has(tag) && isRealLocaleTag(tag);
      });
      if (leftovers.length > 0) {
        logger.warn(
          `Kept ${leftovers.join(", ")} in ${path}/ — not a configured locale. Delete by hand if it's a removed locale.`,
        );
      }
    }
  }

  console.log("");
  console.log(chalk.green("  Translation state has been reset."));
  console.log(
    chalk.dim(
      '  Run "transia translate" to re-translate from scratch.',
    ),
  );
  console.log("");
}
