import chalk from "chalk";
import ora from "ora";
import { loadConfig } from "../state/manager.js";
import { computeCoverage } from "../translate/live.js";
import { logger } from "../utils/logger.js";

/**
 * Translation coverage of the strings the app still uses, read from the
 * committed catalogs (audit C3-16: it used to read only the git-ignored state
 * file, so a fresh clone with complete catalogs said "No translations found").
 */
export async function statusCommand(projectRoot: string): Promise<void> {
  const config = loadConfig(projectRoot);

  const spinner = ora("Scanning source and translation files...").start();
  let coverage;
  try {
    coverage = await computeCoverage(projectRoot, config);
    spinner.stop();
  } catch (error) {
    spinner.stop();
    throw error;
  }
  const { total, locales, unused, parseErrors } = coverage;

  if (total === 0) {
    logger.info(
      "No translatable strings found in your source files. Check the 'include' patterns in transia.config.json.",
    );
    return;
  }

  // Table header
  const colWidths = { locale: 10, total: 8, translated: 12, missing: 9, coverage: 10 };
  const hr = "+" + "-".repeat(colWidths.locale + 2) +
    "+" + "-".repeat(colWidths.total + 2) +
    "+" + "-".repeat(colWidths.translated + 2) +
    "+" + "-".repeat(colWidths.missing + 2) +
    "+" + "-".repeat(colWidths.coverage + 2) + "+";

  console.log("");
  console.log(hr);
  console.log(
    `| ${"Locale".padEnd(colWidths.locale)} | ${"Total".padEnd(colWidths.total)} | ${"Translated".padEnd(colWidths.translated)} | ${"Missing".padEnd(colWidths.missing)} | ${"Coverage".padEnd(colWidths.coverage)} |`,
  );
  console.log(hr);

  for (const { locale, translated, missing } of locales) {
    // Never round a gap up to 100%: 999/1000 shows 99%.
    const pct = translated === total ? 100 : Math.min(99, Math.round((translated / total) * 100));
    // A file that didn't parse contributes no strings: the figure is an upper bound.
    const cell = String(pct + "%" + (parseErrors > 0 ? "*" : "")).padEnd(colWidths.coverage);
    const coverageStr = pct === 100 ? chalk.green(cell) : pct >= 80 ? chalk.yellow(cell) : chalk.red(cell);
    console.log(
      `| ${locale.padEnd(colWidths.locale)} | ${String(total).padEnd(colWidths.total)} | ${String(translated).padEnd(colWidths.translated)} | ${String(missing).padEnd(colWidths.missing)} | ${coverageStr} |`,
    );
  }

  console.log(hr);
  console.log("");
  console.log(chalk.dim(`  Source locale: ${config.sourceLocale}`));
  console.log(chalk.dim(`  Provider: ${config.provider.name}`));
  console.log(chalk.dim(`  Output: ${config.output.format} → ${config.output.path}/`));
  console.log("");

  if (locales.some((l) => l.missing > 0)) {
    console.log(`  Run ${chalk.cyan("transia translate")} to fill the gaps.`);
  }
  // With unparsed files their keys only LOOK unused — and translate refuses
  // --prune then — so never recommend it (R13b review).
  if (unused > 0 && parseErrors === 0) {
    console.log(
      chalk.dim(
        `  ${unused} string${unused === 1 ? "" : "s"} in ${config.output.path}/ ${unused === 1 ? "is" : "are"} no longer used in your code — ` +
          `\`transia translate --prune\` removes ${unused === 1 ? "it" : "them"}.`,
      ),
    );
  }
  if (parseErrors > 0) {
    logger.warn(
      `* ${parseErrors} file(s) couldn't be parsed, so their strings aren't counted. Run \`transia translate\` to see which.`,
    );
  }
  if (locales.some((l) => l.missing > 0) || unused > 0 || parseErrors > 0) console.log("");
}
