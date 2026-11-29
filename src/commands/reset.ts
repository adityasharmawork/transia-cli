import { existsSync, unlinkSync, readdirSync, rmdirSync } from "node:fs";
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
  const removeIfEmpty = (dir: string): void => {
    if (existsSync(dir) && readdirSync(dir).length === 0) rmdirSync(dir);
  };
  for (const locale of locales) {
    const file =
      format === "next-intl"
        ? join(outputDir, `${locale}.json`)
        : join(outputDir, locale, "translation.json");
    if (existsSync(file)) {
      unlinkSync(file);
      deleted++;
    }
    if (format === "i18next") removeIfEmpty(join(outputDir, locale));
  }
  removeIfEmpty(outputDir);
  return deleted;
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

  // Optionally delete output files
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
      // Audit BS-9: delete ONLY the locale files Transia writes — never the whole
      // directory, which may be a misconfigured "src" or hold hand-written files.
      const outputDir = resolve(projectRoot, outputPath);
      const deleted = deleteLocaleFiles(outputDir, config.output.format, [
        config.sourceLocale,
        ...config.targetLocales,
      ]);
      if (deleted > 0) logger.info(`Deleted ${deleted} translation file(s) in ${outputPath}/`);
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
