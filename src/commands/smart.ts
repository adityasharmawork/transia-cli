import { existsSync, readFileSync, readdirSync } from "node:fs";
import { computeMovePlan } from "../setup/next-prefix.js";
import { basename, resolve } from "node:path";
import chalk from "chalk";
import { select, confirm, input } from "@inquirer/prompts";
import { loadCredentials } from "../state/credentials.js";
import { loadConfig } from "../state/manager.js";
import { computeCoverage } from "../translate/live.js";
import { registerProject, protectGitignore } from "../setup/register.js";
import { loginCommand } from "./login.js";
import { initCommand } from "./init.js";
import { translateCommand } from "./translate.js";
import { statusCommand } from "./status.js";
import { applyCommand } from "./apply.js";
import { setupCommand } from "./setup.js";
import { widgetCommand } from "./widget.js";
import { requireAuth } from "../api/auth-guard.js";
import { ExitCode, TransiaError } from "../utils/errors.js";
import { shouldPromptInteractively } from "../utils/tty.js";
import {
  detectApplied,
  summarizeReadiness,
  spendPrompt,
  installPrompt,
} from "./smart-helpers.js";
import type { TransiaConfig } from "../state/schema.js";

interface WorkflowState {
  isLoggedIn: boolean;
  hasConfig: boolean;
  hasProjectOnBackend: boolean;
  hasTranslations: boolean;
  translationsCoverage: number;
  /** Live strings still untranslated, per target locale (only locales with gaps). */
  missing: Array<{ locale: string; missing: number }>;
  /** Coverage couldn't be measured (e.g. a malformed catalog) — raised after the login check. */
  coverageError: unknown;
  hasI18nSetup: boolean;
  hasWidget: boolean;
  hasApplied: boolean;
  /** SEO prefix mode whose routes still sit outside app/[locale] (no locale URLs yet). */
  prefixPending: boolean;
  config: TransiaConfig | null;
}

async function detectWorkflowState(projectRoot: string): Promise<WorkflowState> {
  // 1. Auth — a stored login or a CI token (verified by requireAuth below).
  const credentials = loadCredentials();
  const isLoggedIn = !!credentials || !!process.env.TRANSIA_TOKEN;

  // 2. Config
  const configPath = resolve(projectRoot, "transia.config.json");
  const hasConfig = existsSync(configPath);

  let config: TransiaConfig | null = null;
  let hasProjectOnBackend = false;
  let hasTranslations = false;
  let translationsCoverage = 0;
  let missing: Array<{ locale: string; missing: number }> = [];
  let coverageError: unknown = null;
  let hasI18nSetup = false;
  let hasWidget = false;
  let hasApplied = false;
  let prefixPending = false;

  if (hasConfig) {
    try {
      config = loadConfig(projectRoot);
    } catch {
      // Config exists but is invalid
    }
  }

  if (config) {
    // 3. Backend project
    hasProjectOnBackend = !!(config as Record<string, unknown>).projectId;

    // 4. Translations — coverage of the strings the code still uses, read from
    // the catalogs. A string deleted from the code no longer counts: it used to
    // keep coverage under 100% forever, looping translate (audit C3-9).
    try {
      const coverage = await computeCoverage(projectRoot, config);
      const slots = coverage.total * coverage.locales.length;
      const filled = coverage.locales.reduce((n, l) => n + l.translated, 0);
      hasTranslations = filled > 0;
      // Never round a gap up to 100%.
      translationsCoverage = slots === 0 ? 0 : filled === slots ? 100 : Math.min(99, Math.round((filled / slots) * 100));
      missing = coverage.locales.filter((l) => l.missing > 0).map(({ locale, missing: m }) => ({ locale, missing: m }));
    } catch (error) {
      // A malformed catalog must not hide the login prompt (R13b review): it is
      // raised once the session is verified.
      coverageError = error;
    }

    // 5. i18n setup
    const pkgPath = resolve(projectRoot, "package.json");
    if (existsSync(pkgPath)) {
      try {
        const pkg = JSON.parse(readFileSync(pkgPath, "utf-8"));
        const deps = { ...pkg.dependencies, ...pkg.devDependencies };
        if (config.output.format === "next-intl") {
          hasI18nSetup = "next-intl" in deps;
        } else {
          hasI18nSetup = "i18next" in deps && "react-i18next" in deps;
        }
      } catch {
        // ignore
      }
    }

    // 6. Widget
    const widgetCandidates = ["src/components", "components"].flatMap((d) =>
      [".tsx", ".jsx"].map((ext) => resolve(projectRoot, d, `TransiaLanguageSwitcher${ext}`)),
    );
    hasWidget = widgetCandidates.some((p) => existsSync(p));

    // 7. Has `apply` run? (source references a translation hook)
    hasApplied = detectApplied(projectRoot, config.include, config.exclude);

    // 8. SEO prefix mode: until the routes are under app/[locale] there are no
    //    per-language URLs (guided setup holds the middleware back) — cycle 4.
    if (config.routing === "prefix") {
      const appDir = ["src/app", "app"].map((d) => resolve(projectRoot, d)).find((d) => existsSync(d));
      if (appDir) {
        try {
          const entries = readdirSync(appDir, { withFileTypes: true }).map((d) => ({ name: d.name, isDir: d.isDirectory() }));
          prefixPending = computeMovePlan(entries).move.length > 0;
        } catch {
          prefixPending = false;
        }
      }
    }
  }

  return {
    isLoggedIn,
    hasConfig,
    hasProjectOnBackend,
    hasTranslations,
    translationsCoverage,
    missing,
    coverageError,
    hasI18nSetup,
    hasWidget,
    hasApplied,
    prefixPending,
    config,
  };
}

export interface SmartOptions {
  /** Skip confirmations (CI / scripted). */
  yes?: boolean;
  /** Internal: the user declined (or couldn't be asked about) the widget this run. */
  skipWidget?: boolean;
  /** Internal: translate already ran this run — never loop on it (audit C3-9). */
  translated?: boolean;
  /** Internal: dashboard registration was already attempted this run. */
  registrationTried?: boolean;
  /** Internal: the remaining translation gaps were already reported this run. */
  gapReported?: boolean;
}

export async function smartCommand(
  projectRoot: string,
  options: SmartOptions = {},
  depth = 0,
): Promise<void> {
  if (depth > 5) return;

  // Confirm an action. `--yes` is explicit opt-in (proceed). At a real TTY, ask
  // the human. When non-interactive WITHOUT `--yes`, do NOT assume "yes" — we
  // never silently spend / install / rewrite source unattended, and we never
  // block on stdin. So it returns false (skip) in that case.
  const ask = async (message: string, dflt = true): Promise<boolean> => {
    if (options.yes) return true;
    if (!shouldPromptInteractively(options.yes, process.stdin.isTTY)) return false;
    return confirm({ message, default: dflt });
  };

  const state = await detectWorkflowState(projectRoot);

  console.log("");
  console.log(chalk.bold("  Welcome to Transia!"));
  console.log(chalk.dim("  Smart mode — detecting project state..."));
  console.log("");

  // State 1: Not logged in. Login opens a browser and needs a human, so it only
  // runs at a real TTY — never auto-proceed it unattended (that would open a
  // browser and poll for minutes in CI, even with --yes).
  if (!state.isLoggedIn) {
    if (process.stdin.isTTY !== true) {
      console.log(
        chalk.yellow("  You're not logged in. Run `transia login` first (it opens a browser)."),
      );
      process.exitCode = ExitCode.AUTH_ERROR;
      return;
    }
    console.log(
      chalk.yellow("  You're not logged in yet. Let's get you set up!"),
    );
    console.log("");
    if (!options.yes) {
      const proceed = await confirm({
        message: "Would you like to log in to Transia?",
        default: true,
      });
      if (!proceed) return;
    }
    await loginCommand();
    return smartCommand(projectRoot, options, depth + 1);
  }

  // Logged in locally — now the same account gate as every other command: the
  // server must have confirmed this login (cached ≤72h, bounded offline grace).
  // A revoked/expired session stops here, before anything is created (BS-1).
  await requireAuth();

  // State 2: Logged in but no config
  if (!state.hasConfig) {
    console.log(
      chalk.green("  Logged in ") +
        chalk.dim("— no project initialized yet."),
    );
    console.log("");
    const proceed = await ask("Would you like to initialize Transia in this project?");
    if (!proceed) {
      console.log(chalk.dim("  Run `transia init` to set up (or pass --yes)."));
      return;
    }
    await initCommand(projectRoot, { yes: options.yes });
    return;
  }

  if (state.coverageError) throw state.coverageError;

  // State 3: Config exists but the project isn't on the dashboard — init
  // couldn't reach the server. Retry once per run (audit C3-12 / E3-3: init
  // promised a retry here, but this only debug-logged). Only at a real
  // terminal, asked first: an unattended (CI) registration strands the
  // one-time project key in a throwaway workspace, and every later run then
  // hits "name already exists" (R13b review).
  if (!state.hasProjectOnBackend && state.config && !options.registrationTried) {
    options = { ...options, registrationTried: true };
    const name = basename(projectRoot);
    if (process.stdin.isTTY !== true) {
      console.log(
        chalk.dim("  This project isn't registered on the Transia dashboard yet — run `transia` in a terminal to register it."),
      );
      console.log("");
    } else if (await ask(`Register this project on your Transia dashboard as "${name}"?`)) {
      const register = async (as: string) => {
        const { wroteSecret } = await registerProject(projectRoot, state.config!, as);
        protectGitignore(projectRoot, wroteSecret);
        console.log(chalk.green(`  Registered this project on the Transia dashboard as "${as}".`));
      };
      try {
        try {
          await register(name);
        } catch (error) {
          // The name is taken (the dashboard can't rename projects): at a
          // terminal, ask for another one instead of giving up.
          if (!(error instanceof TransiaError && error.details?.status === 409) || options.yes) throw error;
          const other = (
            await input({
              message: `Your dashboard already has a project named "${name}". Name for this project:`,
              validate: (v) => (v.trim() && v.trim() !== name ? true : "Enter a different name."),
            })
          ).trim();
          await register(other);
        }
      } catch (error) {
        if (error instanceof TransiaError && error.details?.status === 409) {
          console.log(
            chalk.yellow(
              `  Your Transia dashboard already has a project named "${name}". If it's this project, put its projectId in ` +
                "transia.config.json (and its API key in .env.local as TRANSIA_PROJECT_API_KEY); otherwise run `transia` without --yes to register it under another name.",
            ),
          );
        } else {
          const reason = error instanceof Error ? error.message : String(error);
          console.log(
            chalk.dim(`  This project isn't registered on the Transia dashboard yet (${reason}) — Transia will try again next time you run it.`),
          );
        }
      }
      console.log("");
    }
  }

  // States 4–5: translations missing or incomplete. Translate runs at most once
  // per smart run: if it leaves gaps (a provider skipped strings, a validation
  // failed), re-running it in a loop only spends money (audit C3-9).
  if (!state.hasTranslations || state.translationsCoverage < 100) {
    if (options.translated) {
      if (!state.hasTranslations) {
        console.log(
          chalk.yellow("  Nothing was translated — run `transia translate` to see why (no strings found, or the provider failed)."),
        );
        return;
      }
      if (!options.gapReported) {
        options = { ...options, gapReported: true };
        const total = state.missing.reduce((n, l) => n + l.missing, 0);
        console.log(
          chalk.yellow(
            `  ${total} translation${total === 1 ? " is" : "s are"} still missing (${state.missing.map((l) => `${l.locale}: ${l.missing}`).join(", ")}). ` +
              "Run `transia status` for details, or `transia translate` to retry.",
          ),
        );
        console.log("");
      }
    } else {
      if (
        state.config &&
        !(await ask(spendPrompt(state.config.provider.name, state.config.targetLocales)))
      ) {
        console.log(
          chalk.dim(
            state.hasTranslations
              ? `  Left at ${state.translationsCoverage}% — run \`transia translate\` to finish.`
              : "  Skipped — run `transia translate` when you're ready.",
          ),
        );
        return;
      }
      console.log(
        state.hasTranslations
          ? chalk.yellow(`  Translations are ${state.translationsCoverage}% complete — translating missing strings...`)
          : chalk.green("  Project initialized ") + chalk.dim("— translating strings..."),
      );
      console.log("");
      await translateCommand(projectRoot, {});
      return smartCommand(projectRoot, { ...options, translated: true }, depth + 1);
    }
  }

  // State 6: No i18n setup yet — confirm the install, then run.
  if (!state.hasI18nSetup && state.hasTranslations) {
    const library = state.config?.output.format === "next-intl" ? "next-intl" : "i18next";
    if (!(await ask(installPrompt(library)))) {
      console.log(chalk.dim("  Skipped — run `transia setup` when you're ready."));
      return;
    }
    console.log(
      chalk.dim("  Configuring your project to use translations..."),
    );
    console.log("");
    await setupCommand(projectRoot, {});
    return smartCommand(projectRoot, options, depth + 1);
  }

  // State 7: No widget yet. It installs a package and rewrites the layout, so
  // ask first (audit BS-5 — it used to run unattended, even in CI without
  // --yes, contradicting the policy above). Declining moves on to State 8
  // instead of looping back here.
  if (!state.hasWidget && state.hasTranslations && !options.skipWidget) {
    if (await ask("Add the Transia language switcher widget (installs transia-widget and edits your layout)?")) {
      console.log(chalk.dim("  Adding the Transia language switcher widget..."));
      console.log("");
      await widgetCommand(projectRoot, {});
      return smartCommand(projectRoot, options, depth + 1);
    }
    return smartCommand(projectRoot, { ...options, skipWidget: true }, depth + 1);
  }

  // State 8: translations + library + widget are in place. Only claim "fully
  // set up" once `apply` has actually replaced the hardcoded strings; otherwise
  // guide the user to the last step instead of over-claiming.
  const readiness = summarizeReadiness(state.hasApplied);
  // The apply step depends only on apply; unmoved prefix routes only change the
  // title (the move is printed below as the last step).
  const title = state.prefixPending && readiness.applied ? "Almost there — one step left for per-language URLs." : readiness.title;
  console.log(chalk.green.bold(`  ${title}`));
  console.log("");

  if (state.config) {
    console.log(
      `  ${chalk.dim("Source locale:")}   ${state.config.sourceLocale}`,
    );
    console.log(
      `  ${chalk.dim("Target locales:")}  ${state.config.targetLocales.join(", ")}`,
    );
    console.log(
      `  ${chalk.dim("Coverage:")}        ${state.translationsCoverage}%`,
    );
    console.log(
      `  ${chalk.dim("Provider:")}        ${state.config.provider.name}`,
    );
    console.log(
      `  ${chalk.dim("i18n library:")}    ${state.hasI18nSetup ? state.config.output.format : "not configured"}`,
    );
    console.log(
      `  ${chalk.dim("Widget:")}          ${state.hasWidget ? "installed" : "not added"}`,
    );
    console.log(
      `  ${chalk.dim("Applied:")}         ${state.hasApplied ? "yes (t() calls in source)" : chalk.yellow("no — strings still hardcoded")}`,
    );
    console.log("");
  }

  // Make `apply` part of the guided flow when it hasn't run yet.
  if (!readiness.applied && readiness.nextStep) {
    console.log(chalk.yellow(`  Last step: ${readiness.nextStep}`));
    console.log("");
    const runApply = await ask(
      "Run `transia apply` now to replace hardcoded strings with t() calls?",
    );
    if (runApply) {
      await applyCommand(projectRoot, {});
      return smartCommand(projectRoot, options, depth + 1);
    }
  }

  // SEO prefix mode with unmoved routes: the move is the last step. It needs a
  // clean git tree (commits are the user's call), so say exactly what to run.
  if (state.prefixPending) {
    console.log(
      chalk.yellow(
        "  Last step: commit your changes, then run `transia setup --seo --move` — it moves your routes under app/[locale] " +
          "(verified with next build, rolled back on failure) and adds the locale middleware. Until then there are no /es/… URLs.",
      ),
    );
    console.log("");
  }

  // The "what next" menu is interactive only; under --yes / non-interactive we're done.
  if (!shouldPromptInteractively(options.yes, process.stdin.isTTY)) {
    return;
  }

  const action = await select({
    message: "What would you like to do?",
    choices: [
      { value: "status", name: "View translation status" },
      { value: "translate", name: "Re-translate (force all strings)" },
      { value: "apply", name: "Apply t() calls to source files" },
      { value: "setup", name: "Set up / reconfigure i18n library" },
      { value: "widget", name: "Add / regenerate language switcher widget" },
      { value: "exit", name: "Exit" },
    ],
  });

  switch (action) {
    case "status":
      await statusCommand(projectRoot);
      break;
    case "translate":
      await translateCommand(projectRoot, { force: true });
      break;
    case "apply":
      await applyCommand(projectRoot, {});
      break;
    case "setup":
      await setupCommand(projectRoot, {});
      break;
    case "widget":
      await widgetCommand(projectRoot, {});
      break;
    case "exit":
      break;
  }
}
