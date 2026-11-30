import {
  existsSync,
  readFileSync,
  writeFileSync,
  mkdirSync,
} from "node:fs";
import { resolve, dirname, relative } from "node:path";
import { createRequire } from "node:module";
import { parse } from "@babel/parser";
import { execFileSync } from "node:child_process";
import ora from "ora";
import chalk from "chalk";
import { loadConfig } from "../state/manager.js";
import { logger } from "../utils/logger.js";
import { TransiaError, ExitCode } from "../utils/errors.js";
import { isValidLocale } from "../utils/locale.js";
import { safeWriteFile } from "../transform/safe-write.js";

interface WidgetOptions {
  verbose?: boolean;
}

function detectFramework(projectRoot: string): "nextjs" | "react" {
  const pkgPath = resolve(projectRoot, "package.json");
  if (!existsSync(pkgPath)) return "react";
  try {
    const pkg = JSON.parse(readFileSync(pkgPath, "utf-8"));
    const deps = { ...pkg.dependencies, ...pkg.devDependencies };
    if (deps.next) return "nextjs";
  } catch {
    // ignore
  }
  return "react";
}

function detectPackageManager(
  projectRoot: string,
): "pnpm" | "yarn" | "npm" {
  if (existsSync(resolve(projectRoot, "pnpm-lock.yaml"))) return "pnpm";
  if (existsSync(resolve(projectRoot, "yarn.lock"))) return "yarn";
  return "npm";
}

function runInstall(
  pm: "pnpm" | "yarn" | "npm",
  packages: string[],
  projectRoot: string,
  verbose: boolean,
): void {
  const cmd = pm;
  const args =
    pm === "yarn"
      ? ["add", ...packages]
      : pm === "pnpm"
        ? ["add", ...packages]
        : ["install", ...packages];
  execFileSync(cmd, args, {
    cwd: projectRoot,
    stdio: verbose ? "inherit" : "pipe",
  });
}

function isInstalled(
  projectRoot: string,
  packageName: string,
): boolean {
  const pkgPath = resolve(projectRoot, "package.json");
  if (!existsSync(pkgPath)) return false;
  try {
    const pkg = JSON.parse(readFileSync(pkgPath, "utf-8"));
    const deps = { ...pkg.dependencies, ...pkg.devDependencies };
    return packageName in deps;
  } catch {
    return false;
  }
}

function validateLocales(locales: string[]): void {
  // Real BCP-47 (zh-Hant, es-419, fil) — the old /^[a-z]{2}(-[A-Z]{2})?$/ threw on
  // locales the config itself accepts. (Also keeps the generated code injection-safe.)
  for (const locale of locales) {
    if (!isValidLocale(locale) || !/^[A-Za-z0-9-]+$/.test(locale)) {
      throw new TransiaError(
        ExitCode.CONFIG_ERROR,
        `Invalid locale "${locale}". Expected a BCP-47 tag like "en", "en-US" or "zh-Hant".`,
      );
    }
  }
}

export interface NextWidgetOptions {
  /** Cookie mode (default) switches via the NEXT_LOCALE cookie; prefix mode via the URL. */
  routing?: "cookie" | "prefix";
  /** Prefix mode: relative import of setup's i18n/navigation module from the component. */
  navigationImport?: string;
}

/**
 * Generate the TransiaLanguageSwitcher wrapper for Next.js (next-intl), matched
 * to the routing mode (audit BS-4): it used to import useRouter/usePathname from
 * "@/i18n/routing", which cookie mode never creates and prefix mode doesn't
 * export them from — the documented setup → widget path failed to compile.
 */
export function generateNextIntlWidget(
  locales: string[],
  publicKey?: string,
  opts: NextWidgetOptions = {},
): string {
  validateLocales(locales);
  const localesList = locales.map((l) => `"${l}"`).join(", ");
  const projectIdProp = publicKey ? ` projectId=${JSON.stringify(publicKey)}` : "";

  if (opts.routing === "prefix") {
    return `"use client";

import { TransiaWidget } from "transia-widget";
import { createNextIntlProps } from "transia-widget/next-intl";
import { useLocale } from "next-intl";
import { useRouter, usePathname } from "${opts.navigationImport ?? "../i18n/navigation"}";

export function TransiaLanguageSwitcher() {
  const locale = useLocale();
  const router = useRouter();
  const pathname = usePathname();

  const widgetProps = createNextIntlProps({
    locales: [${localesList}],
    currentLocale: locale,
    onLocaleChange: (newLocale) => {
      router.replace(pathname, { locale: newLocale });
    },
  });

  return <TransiaWidget {...widgetProps}${projectIdProp} showBranding />;
}
`;
  }

  // Cookie mode: the locale lives in the NEXT_LOCALE cookie that i18n/request
  // reads — set it and re-render the server components.
  return `"use client";

import { TransiaWidget } from "transia-widget";
import { createNextIntlProps } from "transia-widget/next-intl";
import { useLocale } from "next-intl";
import { useRouter } from "next/navigation";

export function TransiaLanguageSwitcher() {
  const locale = useLocale();
  const router = useRouter();

  const widgetProps = createNextIntlProps({
    locales: [${localesList}],
    currentLocale: locale,
    onLocaleChange: (newLocale) => {
      document.cookie = \`NEXT_LOCALE=\${newLocale}; path=/; max-age=31536000; samesite=lax\`;
      router.refresh();
    },
  });

  return <TransiaWidget {...widgetProps}${projectIdProp} showBranding />;
}
`;
}

/**
 * Generate the TransiaLanguageSwitcher wrapper for React (i18next).
 */
function generateI18nextWidget(
  locales: string[],
  publicKey?: string,
): string {
  validateLocales(locales);
  const localesList = locales.map((l) => `"${l}"`).join(", ");
  const projectIdProp = publicKey ? ` projectId=${JSON.stringify(publicKey)}` : "";
  return `import { TransiaWidget } from "transia-widget";
import { createI18nextProps } from "transia-widget/i18next";
import { useTranslation } from "react-i18next";

export function TransiaLanguageSwitcher() {
  const { i18n } = useTranslation();

  const widgetProps = createI18nextProps({
    locales: [${localesList}],
    currentLanguage: i18n.language,
    changeLanguage: (lng) => i18n.changeLanguage(lng),
  });

  return <TransiaWidget {...widgetProps}${projectIdProp} showBranding />;
}
`;
}

/** The project's Next.js root/[locale] layout, if any (src/ and .js included). */
function findNextLayout(projectRoot: string): string | null {
  const candidates = ["src/app", "app"].flatMap((dir) =>
    ["[locale]/layout", "layout"].flatMap((f) => [".tsx", ".jsx", ".js"].map((ext) => `${dir}/${f}${ext}`)),
  );
  for (const name of candidates) {
    const full = resolve(projectRoot, name);
    if (existsSync(full)) return full;
  }
  return null;
}

/**
 * Find the root App component for React projects.
 */
function findReactApp(projectRoot: string): string | null {
  const candidates = ["src/App.tsx", "src/App.jsx", "src/App.js", "src/app.tsx", "src/app.jsx"];
  for (const name of candidates) {
    const full = resolve(projectRoot, name);
    if (existsSync(full)) return full;
  }
  return null;
}

const traverse = createRequire(import.meta.url)("@babel/traverse").default ??
  createRequire(import.meta.url)("@babel/traverse");

const parseJsx = (source: string) =>
  parse(source, { sourceType: "module", plugins: ["jsx", "typescript"] });

export interface InjectResult {
  output: string;
  injected: boolean;
  reason?: string;
}

/**
 * Insert `import { TransiaLanguageSwitcher }` and `<TransiaLanguageSwitcher />`
 * into a layout / App file, at AST positions (audit BS-5 — the old regex
 * fallback put the element AFTER the returned root: adjacent JSX roots, a syntax
 * error written to disk). Next.js: INSIDE <NextIntlClientProvider> — the widget's
 * useLocale() needs that context (outside it, it throws). React: as the last
 * child of the component's returned root element. The result must re-parse, or
 * nothing changes. Pure.
 */
export function injectWidget(source: string, importPath: string, framework: "nextjs" | "react"): InjectResult {
  let ast;
  try {
    ast = parseJsx(source);
  } catch {
    return { output: source, injected: false, reason: "the file doesn't parse" };
  }
  let already = false;
  let providerClose: number | null = null;
  let rootClose: number | null = null;
  let lastImportEnd = -1;
  for (const node of ast.program.body as any[]) {
    if (node.type === "ImportDeclaration") lastImportEnd = Math.max(lastImportEnd, node.end);
  }
  traverse(ast, {
    JSXOpeningElement(p: any) {
      if (p.node.name?.type === "JSXIdentifier" && p.node.name.name === "TransiaLanguageSwitcher") already = true;
    },
    JSXElement(p: any) {
      const n = p.node;
      if (providerClose === null && n.openingElement.name?.name === "NextIntlClientProvider" && n.closingElement) {
        providerClose = n.closingElement.start;
      }
    },
    ReturnStatement(p: any) {
      // The component's returned root: the first top-level `return <X>…</X>` of a function.
      if (rootClose !== null) return;
      let arg = p.node.argument;
      while (arg?.type === "ParenthesizedExpression") arg = arg.expression;
      if ((arg?.type === "JSXElement" && arg.closingElement) || arg?.type === "JSXFragment") {
        rootClose = arg.type === "JSXFragment" ? arg.closingFragment.start : arg.closingElement.start;
      }
    },
  });
  if (already) return { output: source, injected: false, reason: "already present" };

  const at = framework === "nextjs" ? providerClose : rootClose;
  if (at === null) {
    return {
      output: source,
      injected: false,
      reason:
        framework === "nextjs"
          ? "no <NextIntlClientProvider> in the layout — run `transia setup` first"
          : "couldn't find the component's returned root element",
    };
  }

  const eol = source.includes("\r\n") ? "\r\n" : "\n";
  const importLine = `import { TransiaLanguageSwitcher } from "${importPath}";`;
  const directivesEnd = ((ast.program as any).directives ?? []).reduce((m: number, d: any) => Math.max(m, d.end), -1);
  const importAfter = Math.max(lastImportEnd, directivesEnd);
  const importPos = importAfter >= 0 ? importAfter : 0;
  const importText = importAfter >= 0 ? `${eol}${importLine}` : `${importLine}${eol}`;

  // Edits applied back-to-front so earlier offsets stay valid.
  let output = source.slice(0, at) + "<TransiaLanguageSwitcher />" + source.slice(at);
  output = output.slice(0, importPos) + importText + output.slice(importPos);
  try {
    parseJsx(output);
  } catch {
    return { output: source, injected: false, reason: "the edit would not re-parse" };
  }
  return { output, injected: true };
}

/** A relative module specifier from `fromDir` to `toFile` (extension dropped). */
function relativeImport(fromDir: string, toFile: string): string {
  let rel = relative(fromDir, toFile).replace(/\\/g, "/").replace(/\.(tsx|jsx|ts|js)$/, "");
  if (!rel.startsWith(".")) rel = `./${rel}`;
  return rel;
}

export async function widgetCommand(
  projectRoot: string,
  options: WidgetOptions,
): Promise<void> {
  if (options.verbose) {
    logger.setLevel("debug");
  }

  const config = loadConfig(projectRoot);
  const framework = detectFramework(projectRoot);
  const pm = detectPackageManager(projectRoot);
  const allLocales = [config.sourceLocale, ...config.targetLocales];
  const created: string[] = [];

  console.log("");
  console.log(
    `  ${chalk.dim("Detected:")} ${framework === "nextjs" ? "Next.js" : "React"} project`,
  );
  console.log(
    `  ${chalk.dim("Locales:")}  ${allLocales.join(", ")}`,
  );
  console.log("");

  // 1. Install transia-widget
  if (!isInstalled(projectRoot, "transia-widget")) {
    const spinner = ora("Installing transia-widget...").start();
    try {
      runInstall(pm, ["transia-widget"], projectRoot, !!options.verbose);
      spinner.succeed("Installed transia-widget");
    } catch (error) {
      spinner.fail("Failed to install transia-widget");
      throw new TransiaError(
        ExitCode.GENERAL_ERROR,
        `Failed to install transia-widget: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  } else {
    logger.info("transia-widget already installed, skipping.");
  }

  // 2. Generate the wrapper component
  const componentsDir = existsSync(resolve(projectRoot, "src", "components"))
    ? resolve(projectRoot, "src", "components")
    : existsSync(resolve(projectRoot, "components"))
      ? resolve(projectRoot, "components")
      : existsSync(resolve(projectRoot, "src"))
        ? resolve(projectRoot, "src", "components")
        : resolve(projectRoot, "components");

  mkdirSync(componentsDir, { recursive: true });

  // A JavaScript project (no tsconfig) gets .jsx — a .tsx file there would make
  // Next try to set up TypeScript.
  const ext = existsSync(resolve(projectRoot, "tsconfig.json")) ? ".tsx" : ".jsx";
  const widgetPath = resolve(componentsDir, `TransiaLanguageSwitcher${ext}`);
  const navigationFile = ["ts", "tsx", "js", "jsx"]
    .map((e) => resolve(projectRoot, "i18n", `navigation.${e}`))
    .find((f) => existsSync(f));
  if (config.output.format === "next-intl" && config.routing === "prefix" && !navigationFile) {
    logger.warn("Prefix routing is configured but i18n/navigation.ts is missing — run `transia setup --seo` first.");
  }
  if (!existsSync(widgetPath)) {
    const publicKey = (config as Record<string, unknown>).publicKey as
      | string
      | undefined;
    const widgetContent =
      config.output.format === "next-intl"
        ? generateNextIntlWidget(allLocales, publicKey, {
            routing: config.routing === "prefix" ? "prefix" : "cookie",
            navigationImport: relativeImport(
              componentsDir,
              navigationFile ?? resolve(projectRoot, "i18n", "navigation.ts"),
            ),
          })
        : generateI18nextWidget(allLocales, publicKey);

    writeFileSync(widgetPath, widgetContent, "utf-8");
    created.push(widgetPath.replace(projectRoot + "/", ""));
  } else {
    logger.info("TransiaLanguageSwitcher.tsx already exists, skipping.");
  }

  // 3. Inject widget into layout/app file
  const spinner = ora("Injecting widget into layout...").start();

  let layoutFile: string | null;
  if (framework === "nextjs") {
    layoutFile = findNextLayout(projectRoot);
  } else {
    layoutFile = findReactApp(projectRoot);
  }

  let injected = false;
  if (layoutFile) {
    const source = readFileSync(layoutFile, "utf-8");
    const result = injectWidget(source, relativeImport(dirname(layoutFile), widgetPath), framework);
    if (result.injected) {
      const backupPath = resolve(
        projectRoot,
        ".transia-backup",
        "widget",
        new Date().toISOString().replace(/[:.]/g, "-"),
        relative(projectRoot, layoutFile),
      );
      injected = safeWriteFile(layoutFile, result.output, { backupPath }) === "written";
    } else if (result.reason !== "already present") {
      logger.warn(`Could not auto-inject <TransiaLanguageSwitcher />: ${result.reason}.`);
    }
    if (injected) {
      spinner.succeed(
        `Injected <TransiaLanguageSwitcher /> into ${layoutFile.replace(projectRoot + "/", "")}`,
      );
      created.push(`${layoutFile.replace(projectRoot + "/", "")} (modified)`);
    } else {
      spinner.info("Widget already present or manual injection needed.");
    }
  } else {
    spinner.warn(
      "Could not find layout file. Please add <TransiaLanguageSwitcher /> manually.",
    );
  }

  // Summary
  console.log("");
  console.log(chalk.green.bold("  Language switcher widget added!"));
  console.log("");

  if (created.length > 0) {
    console.log(`  ${chalk.dim("Created/Modified:")}`);
    for (const file of created) {
      console.log(`    ${chalk.cyan(file)}`);
    }
    console.log("");
  }

  console.log(
    `  The floating language switcher will appear in the ${chalk.bold("bottom-right")} corner.`,
  );
  console.log(
    `  Customize it by editing ${chalk.yellow(widgetPath.replace(projectRoot + "/", ""))}.`,
  );
  console.log("");

  if (!injected && layoutFile) {
    console.log(chalk.yellow.bold("  Manual step required:"));
    console.log("");
    console.log(
      `  Add ${chalk.cyan("<TransiaLanguageSwitcher />")} to your layout:`,
    );
    console.log("");
    console.log(
      chalk.dim(
        `    import { TransiaLanguageSwitcher } from "${framework === "nextjs" ? "@/components" : "./components"}/TransiaLanguageSwitcher";`,
      ),
    );
    console.log("");
    console.log(chalk.dim("    // Inside your layout/App return:"));
    console.log(chalk.dim("    <TransiaLanguageSwitcher />"));
    console.log("");
  }
}
