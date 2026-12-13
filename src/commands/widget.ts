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
import { spawnCommand } from "../utils/spawn.js";
import { detectPackageManager, installArgs, type PackageManager } from "../utils/package-manager.js";
import { syncLocaleArray } from "../setup/locale-sync.js";
import { isTypeScriptProject } from "../utils/project.js";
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

function runInstall(
  pm: PackageManager,
  packages: string[],
  projectRoot: string,
  verbose: boolean,
): void {
  const cmd = pm;
  const args = installArgs(pm, packages);
  // npm/pnpm/yarn are .cmd shims on Windows (fixed package names only).
  const run = spawnCommand(cmd, args);
  execFileSync(run.file, run.args, {
    shell: run.shell,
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
  /** Prefix mode, TypeScript: relative import of i18n/routing, for the typed locale cast. */
  routingImport?: string;
  /** Emitting a .tsx component (adds the typed locale cast next-intl's router needs). */
  typescript?: boolean;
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
  // A JSX EXPRESSION, not a string attribute: JSX attribute strings don't process
  // escapes, so a quote/backslash in the key would break the generated code.
  const projectIdProp = publicKey ? ` projectId={${JSON.stringify(publicKey)}}` : "";

  if (opts.routing === "prefix") {
    // next-intl's createNavigation types `locale` as the routing's locale union;
    // the widget hands over a string → cast in TS (it would fail `next build`).
    const typed = !!opts.typescript;
    const routingImport = typed
      ? `\nimport { routing } from "${opts.routingImport ?? "../i18n/routing"}";`
      : "";
    const localeArg = typed ? "newLocale as (typeof routing.locales)[number]" : "newLocale";
    return `"use client";

import { TransiaWidget } from "transia-widget";
import { createNextIntlProps } from "transia-widget/next-intl";
import { useLocale } from "next-intl";
import { useRouter, usePathname } from "${opts.navigationImport ?? "../i18n/navigation"}";${routingImport}

export function TransiaLanguageSwitcher() {
  const locale = useLocale();
  const router = useRouter();
  const pathname = usePathname();

  const widgetProps = createNextIntlProps({
    locales: [${localesList}],
    currentLocale: locale,
    onLocaleChange: (newLocale) => {
      router.replace(pathname, { locale: ${localeArg} });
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
  // A JSX EXPRESSION, not a string attribute: JSX attribute strings don't process
  // escapes, so a quote/backslash in the key would break the generated code.
  const projectIdProp = publicKey ? ` projectId={${JSON.stringify(publicKey)}}` : "";
  return `import { TransiaWidget } from "transia-widget";
import { createI18nextProps } from "transia-widget/i18next";
import { useTranslation } from "react-i18next";

export function TransiaLanguageSwitcher() {
  const { i18n } = useTranslation();

  const widgetProps = createI18nextProps({
    locales: [${localesList}],
    currentLanguage: i18n.language,
    // Returns nothing: i18n.changeLanguage resolves to a TFunction, which the
    // widget's \`void | Promise<void>\` callback type rejects (TS2322) (C3-5).
    changeLanguage: (lng) => {
      void i18n.changeLanguage(lng);
    },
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
  let hasImport = false;
  let providerClose: number | null = null;
  let lastImportEnd = -1;
  for (const node of ast.program.body as any[]) {
    if (node.type !== "ImportDeclaration") continue;
    lastImportEnd = Math.max(lastImportEnd, node.end);
    if (node.specifiers.some((sp: any) => sp.local?.name === "TransiaLanguageSwitcher")) hasImport = true;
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
  });
  if (already) return { output: source, injected: false, reason: "already present" };

  const at = framework === "nextjs" ? providerClose : appRootClose(ast);
  if (at === null) {
    const hasProviderName = /\bNextIntlClientProvider\b/.test(source);
    return {
      output: source,
      injected: false,
      reason:
        framework === "nextjs"
          ? hasProviderName
            ? "the <NextIntlClientProvider> here has no children slot (self-closing / member / in another file) — add the widget inside it by hand"
            : "no <NextIntlClientProvider> in the layout — run `transia setup` first"
          : "couldn't find the App component's own returned root element (or it is a <Routes> root)",
    };
  }
  const eol = source.includes("\r\n") ? "\r\n" : "\n";
  const importLine = `import { TransiaLanguageSwitcher } from "${importPath}";`;
  // An existing import is reused — a second one would be a duplicate binding.
  const directivesEnd = ((ast.program as any).directives ?? []).reduce((m: number, d: any) => Math.max(m, d.end), -1);
  const importAfter = Math.max(lastImportEnd, directivesEnd);
  const importPos = importAfter >= 0 ? importAfter : 0;
  const importText = importAfter >= 0 ? `${eol}${importLine}` : `${importLine}${eol}`;

  // Edits applied back-to-front so earlier offsets stay valid.
  let output = source.slice(0, at) + "<TransiaLanguageSwitcher />" + source.slice(at);
  if (!hasImport) output = output.slice(0, importPos) + importText + output.slice(importPos);
  try {
    parseJsx(output);
  } catch {
    return { output: source, injected: false, reason: "the edit would not re-parse" };
  }
  return { output, injected: true };
}

/** Router roots that only accept <Route> children — never inject into them. */
const ROUTER_ROOTS = new Set(["Routes", "Switch"]);

/**
 * Where to insert in a React App: before the closing tag of the root element
 * that the APP component itself renders — its default export / `App` function's
 * FINAL top-level return (or expression body). Not the first JSX return in the
 * file, which could be a helper component, an early `if (loading) return …`, or a
 * module-level `.map` (R5b review). Null when there's no safe spot.
 */
function appRootClose(ast: any): number | null {
  const body = ast.program.body as any[];
  const fnByName = new Map<string, any>();
  for (const n of body) {
    const decl = n.type === "ExportNamedDeclaration" ? n.declaration : n;
    if (decl?.type === "FunctionDeclaration" && decl.id) fnByName.set(decl.id.name, decl);
    if (decl?.type === "VariableDeclaration") {
      for (const d of decl.declarations) {
        if (d.id?.type === "Identifier" && (d.init?.type === "ArrowFunctionExpression" || d.init?.type === "FunctionExpression")) {
          fnByName.set(d.id.name, d.init);
        }
      }
    }
  }
  let app: any = null;
  for (const n of body) {
    if (n.type !== "ExportDefaultDeclaration") continue;
    const d = n.declaration;
    if (d.type === "FunctionDeclaration" || d.type === "ArrowFunctionExpression" || d.type === "FunctionExpression") app = d;
    else if (d.type === "Identifier") app = fnByName.get(d.name) ?? null;
  }
  app ??= fnByName.get("App") ?? null;
  if (!app) return null;

  let root: any = null;
  if (app.body?.type === "BlockStatement") {
    const returns = app.body.body.filter((st: any) => st.type === "ReturnStatement");
    root = returns.length > 0 ? returns[returns.length - 1].argument : null;
  } else {
    root = app.body;
  }
  while (root?.type === "ParenthesizedExpression") root = root.expression;
  if (root?.type === "JSXFragment") return root.closingFragment.start;
  if (root?.type !== "JSXElement" || !root.closingElement) return null;
  if (ROUTER_ROOTS.has(root.openingElement.name?.name)) return null;
  return root.closingElement.start;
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
  // Next try to set up TypeScript. An existing component (either extension) is
  // reused, so a re-run never writes a second copy next to the first.
  const typescript = isTypeScriptProject(projectRoot); // same rule as setup
  const existingWidget = [".tsx", ".jsx"]
    .map((e) => resolve(componentsDir, `TransiaLanguageSwitcher${e}`))
    .find((f) => existsSync(f));
  const widgetPath = existingWidget ?? resolve(componentsDir, `TransiaLanguageSwitcher${typescript ? ".tsx" : ".jsx"}`);
  const i18nFile = (name: string) =>
    ["ts", "tsx", "js", "jsx"].map((e) => resolve(projectRoot, "i18n", `${name}.${e}`)).find((f) => existsSync(f));
  const navigationFile = i18nFile("navigation");
  // Prefix (SEO) mode is detected from the project itself too: `setup --seo`
  // didn't use to persist routing: "prefix", and a cookie-mode widget can't
  // switch locale on /es/… routes (R5b review).
  const prefixMode =
    config.routing === "prefix" ||
    !!navigationFile ||
    existsSync(resolve(projectRoot, "app", "[locale]")) ||
    existsSync(resolve(projectRoot, "src", "app", "[locale]"));
  if (config.output.format === "next-intl" && prefixMode && !navigationFile) {
    logger.warn("Prefix routing is in use but i18n/navigation.ts is missing — run `transia setup --seo` first.");
  }
  // A component written by the old generator imported "@/i18n/routing" and never
  // compiled — regenerate it rather than keep a broken file.
  const stale = existingWidget ? readFileSync(existingWidget, "utf-8").includes("@/i18n/routing") : false;
  if (!existingWidget || stale) {
    const publicKey = (config as Record<string, unknown>).publicKey as
      | string
      | undefined;
    const widgetContent =
      config.output.format === "next-intl"
        ? generateNextIntlWidget(allLocales, publicKey, {
            routing: prefixMode ? "prefix" : "cookie",
            navigationImport: relativeImport(
              componentsDir,
              navigationFile ?? resolve(projectRoot, "i18n", "navigation.ts"),
            ),
            routingImport: relativeImport(
              componentsDir,
              i18nFile("routing") ?? resolve(projectRoot, "i18n", "routing.ts"),
            ),
            typescript: widgetPath.endsWith(".tsx"),
          })
        : generateI18nextWidget(allLocales, publicKey);

    writeFileSync(widgetPath, widgetContent, "utf-8");
    created.push(`${relative(projectRoot, widgetPath)}${stale ? " (regenerated)" : ""}`);
  } else {
    // Keep the switcher's locale list in step with the config (locales added
    // after the widget was generated), editing only that array (C3-10).
    const existing = readFileSync(widgetPath, "utf-8");
    const synced = syncLocaleArray(existing, allLocales);
    if (synced?.changed) {
      writeFileSync(widgetPath, synced.output, "utf-8");
      created.push(`${relative(projectRoot, widgetPath)} (locales updated: ${allLocales.join(", ")})`);
    } else if (synced?.extra.length) {
      logger.info(
        `${relative(projectRoot, widgetPath)} also offers ${synced.extra.join(", ")}, which transia.config.json doesn't list — kept as is.`,
      );
    } else if (!synced) {
      logger.warn(`${relative(projectRoot, widgetPath)}: couldn't find its locales list — make sure it lists ${allLocales.join(", ")}.`);
    } else {
      logger.info(`${relative(projectRoot, widgetPath)} already exists, skipping.`);
    }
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
  let alreadyPresent = false;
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
    } else if (result.reason === "already present") {
      alreadyPresent = true;
    } else {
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

  // Summary — say what actually happened (R5b review).
  console.log("");
  if (injected) console.log(chalk.green.bold("  Language switcher widget added!"));
  else if (alreadyPresent) console.log(chalk.green.bold("  The language switcher is already in place."));
  else console.log(chalk.yellow.bold("  Language switcher component created — one manual step left."));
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

  if (!injected && !alreadyPresent) {
    console.log(chalk.yellow.bold("  Manual step required:"));
    console.log("");
    console.log(
      `  Add ${chalk.cyan("<TransiaLanguageSwitcher />")} to your layout:`,
    );
    console.log("");
    console.log(
      chalk.dim(
        `    import { TransiaLanguageSwitcher } from "${layoutFile ? relativeImport(dirname(layoutFile), widgetPath) : relative(projectRoot, widgetPath).replace(/\.(tsx|jsx)$/, "")}";`,
      ),
    );
    console.log("");
    console.log(
      chalk.dim(
        framework === "nextjs"
          ? "    // Inside <NextIntlClientProvider> in your layout:"
          : "    // Inside the element your App component returns:",
      ),
    );
    console.log(chalk.dim("    <TransiaLanguageSwitcher />"));
    console.log("");
  }
}
