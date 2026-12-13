import { existsSync, readFileSync } from "node:fs";
import { resolve, basename } from "node:path";
import chalk from "chalk";
import ora from "ora";
import { select, input, checkbox, confirm } from "@inquirer/prompts";
import { saveConfig, loadConfig } from "../state/manager.js";
import { createDefaultConfig } from "../state/schema.js";
import { registerProject, protectGitignore } from "../setup/register.js";
import { logger } from "../utils/logger.js";
import { shouldPromptInteractively } from "../utils/tty.js";
import { isValidLocale } from "../utils/locale.js";

interface InitOptions {
  yes?: boolean;
}

/**
 * Validate the comma-separated target locales typed at init. Any BCP-47 tag
 * the config accepts is valid — zh-Hans, es-419, zh-Hant-TW (audit C3-12: a
 * `^[a-z]{2}(-[A-Z]{2})?$` regex rejected them here while the config allowed
 * them). Tags that canonicalize to the same locale (es, ES) are a duplicate.
 */
export function validateLocaleInput(value: string): true | string {
  const locales = value
    .split(",")
    .map((l) => l.trim())
    .filter(Boolean);
  if (locales.length === 0) return "At least one locale is required.";
  const seen = new Set<string>();
  for (const loc of locales) {
    if (!isValidLocale(loc)) return `Invalid locale: "${loc}". Use a BCP-47 tag like "es", "pt-BR", "zh-Hans" or "es-419".`;
    const canonical = Intl.getCanonicalLocales(loc)[0];
    if (seen.has(canonical)) return `"${loc}" is listed twice.`;
    seen.add(canonical);
  }
  return true;
}

function detectFramework(projectRoot: string): string {
  const pkgPath = resolve(projectRoot, "package.json");
  if (!existsSync(pkgPath)) return "React";
  try {
    const pkg = JSON.parse(readFileSync(pkgPath, "utf-8"));
    const deps = { ...pkg.dependencies, ...pkg.devDependencies };
    if (deps.next) return "Next.js";
    if (deps["@remix-run/react"]) return "Remix";
    if (deps.gatsby) return "Gatsby";
  } catch {
    // Ignore parse errors
  }
  return "React";
}

export function detectDirs(projectRoot: string): string[] {
  const dirs: string[] = [];
  if (existsSync(resolve(projectRoot, "app"))) dirs.push("app");
  if (existsSync(resolve(projectRoot, "src"))) dirs.push("src");
  if (existsSync(resolve(projectRoot, "pages"))) dirs.push("pages");
  // A root components/ is the default for create-next-app without src/ and for
  // shadcn/ui — it was silently never scanned (audit E2-1). (src/components is
  // already covered by src/.)
  if (existsSync(resolve(projectRoot, "components"))) dirs.push("components");
  return dirs;
}

export { gitignoreAdditions } from "../setup/register.js";

async function promptOptions(framework: string) {
  // 1. Output format
  const outputFormat = await select({
    message: "Which i18n format would you like to use?",
    choices: [
      {
        value: "next-intl" as const,
        name: "next-intl (recommended for Next.js)",
      },
      {
        value: "i18next" as const,
        name: "i18next (recommended for React / Vite)",
      },
    ],
    default: framework === "Next.js" ? "next-intl" : "i18next",
  });

  // 2. Target locales
  const localesInput = await input({
    message:
      "Which locales do you want to translate to? (comma-separated, e.g. es,fr,de)",
    default: "es",
    validate: validateLocaleInput,
  });
  const targetLocales = [
    ...new Set(
      localesInput
        .split(",")
        .map((l) => l.trim())
        .filter(Boolean)
        .map((l) => Intl.getCanonicalLocales(l)[0]),
    ),
  ];

  // 3. Next.js + next-intl: per-language URLs for SEO? (prefix mode was only
  // discoverable through `setup --seo` — roadmap SEO item.)
  let routing: "cookie" | "prefix" = "cookie";
  let siteUrl: string | undefined;
  if (framework === "Next.js" && outputFormat === "next-intl") {
    const seo = await confirm({
      message:
        "Is this a public site where search traffic matters? Each language then gets its own URL (/es/pricing) and your pages move under app/[locale] (setup guides you, or does it with a build check) — recommended for marketing sites; apps behind a login don't need it.",
      default: false,
    });
    if (seo) {
      routing = "prefix";
      const url = await input({
        message: "Site URL, for hreflang links and the sitemap (e.g. https://example.com) — leave empty to skip:",
        validate: (v) => v.trim() === "" || siteBase(v) !== null || "Enter an absolute http(s) URL like https://example.com",
      });
      siteUrl = siteBase(url) ?? undefined;
    }
  }

  // 4. Provider
  const providerChoice = await select({
    message: "How would you like to handle AI translations?",
    choices: [
      {
        value: "auto",
        name: "Auto-detect from API keys (recommended)",
      },
      { value: "openai", name: "OpenAI (GPT-4o)" },
      { value: "anthropic", name: "Anthropic (Claude)" },
      { value: "gemini", name: "Google Gemini" },
      { value: "grok", name: "Grok (xAI)" },
      {
        value: "managed",
        name: "Managed (Transia cloud — no API key needed)",
      },
      {
        value: "priority",
        name: "Custom priority order (multiple providers)",
      },
    ],
  });

  // 5. Custom priority if selected
  let providerPriority: string[] | undefined;
  let providerName = providerChoice;

  if (providerChoice === "priority") {
    const selected = await checkbox({
      message: "Select providers in priority order (highest priority first):",
      choices: [
        { value: "gemini", name: "Google Gemini (fastest / cheapest)" },
        { value: "grok", name: "Grok (xAI)" },
        { value: "openai", name: "OpenAI" },
        { value: "anthropic", name: "Anthropic Claude" },
      ],
    });
    if (selected.length === 0) {
      logger.warn("No providers selected, falling back to auto-detect.");
    } else {
      providerPriority = selected;
    }
    providerName = "auto";
  }

  return { outputFormat, targetLocales, provider: providerName, providerPriority, routing, siteUrl };
}

/**
 * The site's base URL from an absolute http(s) URL: origin + path, without a
 * trailing slash, query or hash ("https://example.com/docs/?x" →
 * "https://example.com/docs" — a site served under a sub-path keeps it), else null.
 */
function siteBase(value: string): string | null {
  try {
    const u = new URL(value.trim());
    return u.protocol === "http:" || u.protocol === "https:" ? u.origin + u.pathname.replace(/\/+$/, "") : null;
  } catch {
    return null;
  }
}

export async function initCommand(
  projectRoot: string,
  options: InitOptions = {},
): Promise<void> {
  const configPath = resolve(projectRoot, "transia.config.json");

  if (existsSync(configPath)) {
    logger.info(
      chalk.yellow(
        "transia.config.json already exists. Skipping initialization.",
      ),
    );
    return;
  }

  // Auto-detect project structure
  const detectedDirs = detectDirs(projectRoot);
  const framework = detectFramework(projectRoot);

  console.log("");
  console.log(`  ${chalk.dim("Detected:")} ${framework} project`);
  if (detectedDirs.length > 0) {
    console.log(
      `  ${chalk.dim("Scanning:")} ${detectedDirs.join(", ")} directories`,
    );
  }
  console.log("");

  // Interactive prompts (skip in non-interactive mode)
  const isInteractive = shouldPromptInteractively(options.yes, process.stdin.isTTY);

  let userChoices: {
    outputFormat: "next-intl" | "i18next";
    targetLocales: string[];
    provider: string;
    providerPriority?: string[];
    routing?: "cookie" | "prefix";
    siteUrl?: string;
  };

  if (isInteractive) {
    userChoices = await promptOptions(framework);
  } else {
    userChoices = {
      outputFormat: framework === "Next.js" ? "next-intl" : "i18next",
      targetLocales: ["es"],
      provider: "auto",
    };
  }

  const config = createDefaultConfig({
    detectedDirs,
    provider: userChoices.provider,
    providerPriority: userChoices.providerPriority,
    targetLocales: userChoices.targetLocales,
    outputFormat: userChoices.outputFormat,
  });
  if (userChoices.routing) config.routing = userChoices.routing;
  if (userChoices.siteUrl) config.siteUrl = userChoices.siteUrl;
  saveConfig(projectRoot, config);

  // Register project on backend dashboard
  const projectName = isInteractive
    ? await input({
        message: "Project name (shown on Transia dashboard):",
        default: basename(projectRoot),
        validate: (v) =>
          v.trim().length > 0 ? true : "Project name is required.",
      })
    : basename(projectRoot);

  let wroteSecret = false; // set once the project API key is in .env.local
  const regSpinner = ora("Registering project on Transia dashboard...").start();
  try {
    ({ wroteSecret } = await registerProject(projectRoot, config, projectName));
    regSpinner.succeed("Project registered on dashboard");
  } catch (error) {
    regSpinner.warn(
      "Could not register project on dashboard — run `transia` (no arguments) later to retry",
    );
    logger.debug(
      `Project registration failed: ${error instanceof Error ? error.message : String(error)}`,
    );
  }

  // Keep Transia's state — and the .env.local secret — out of git.
  protectGitignore(projectRoot, wroteSecret);

  // Print success and instructions
  console.log("");
  console.log(chalk.green.bold("  Transia initialized successfully!"));
  console.log("");
  console.log(
    `  ${chalk.dim("Provider:")}  ${userChoices.provider}${userChoices.providerPriority ? ` (priority: ${userChoices.providerPriority.join(" → ")})` : ""}`,
  );
  console.log(
    `  ${chalk.dim("Locales:")}   ${userChoices.targetLocales.join(", ")}`,
  );
  console.log(
    `  ${chalk.dim("Format:")}    ${userChoices.outputFormat}`,
  );
  if (config.routing === "prefix") {
    console.log(
      `  ${chalk.dim("Routing:")}   per-language URLs (/es/…)${config.siteUrl ? ` · ${config.siteUrl}` : ""} — \`transia setup\` scaffolds it`,
    );
  }
  console.log("");

  if (userChoices.provider !== "managed") {
    console.log(chalk.bold("  Next steps:"));
    console.log("");
    console.log(
      `  ${chalk.cyan("1.")} Add your AI provider's API key to ${chalk.yellow(".env")} or ${chalk.yellow(".env.local")}:`,
    );
    console.log("");
    console.log(
      `     GEMINI_API_KEY=your-key         ${chalk.dim("# Google Gemini")}`,
    );
    console.log(
      `     XAI_API_KEY=your-key            ${chalk.dim("# Grok")}`,
    );
    console.log(
      `     OPENAI_API_KEY=your-key         ${chalk.dim("# OpenAI")}`,
    );
    console.log(
      `     ANTHROPIC_API_KEY=your-key      ${chalk.dim("# Anthropic Claude")}`,
    );
    console.log("");
  }

  console.log(
    `  ${chalk.cyan(userChoices.provider === "managed" ? "1." : "2.")} Run your first translation:`,
  );
  console.log("");
  console.log(`     ${chalk.green("npx transia translate")}`);
  console.log("");
}
