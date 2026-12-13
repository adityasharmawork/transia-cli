import {
  existsSync,
  readFileSync,
  writeFileSync,
  mkdirSync,
  copyFileSync,
  unlinkSync,
  readdirSync,
  rmSync,
  rmdirSync,
  renameSync,
  statSync,
} from "node:fs";
import { resolve, relative, dirname, join, basename } from "node:path";
import { execFileSync } from "node:child_process";
import { spawnCommand } from "../utils/spawn.js";
import { detectPackageManager, installArgs, type PackageManager } from "../utils/package-manager.js";
import { syncLocaleArray } from "../setup/locale-sync.js";
import { isTypeScriptProject } from "../utils/project.js";
import ora from "ora";
import chalk from "chalk";
import { parse as parseModule } from "@babel/parser";
import { loadConfig } from "../state/manager.js";
import { logger } from "../utils/logger.js";
import { TransiaError, ExitCode } from "../utils/errors.js";
import {
  cookieRequestConfig,
  localesModule,
  wrapLayoutForNextIntl,
  addNextIntlPlugin,
} from "../setup/next-cookie.js";
import {
  routingModule,
  navigationModule,
  prefixRequestConfig,
  middlewareSource,
  localeLayoutTemplate,
  nextMajorFromPackage,
  middlewareFilename,
  computeMovePlan,
  routesOutsideLocale,
  transformLayoutForPrefix,
  metadataHelperModule,
  sitemapModule,
} from "../setup/next-prefix.js";
import { safeWriteFile, WRITTEN_SUFFIX } from "../transform/safe-write.js";
import { readCatalogs } from "../output/reader.js";
import { detectApplied } from "./smart-helpers.js";
import type { TransiaConfig } from "../state/schema.js";

interface SetupOptions {
  verbose?: boolean;
  /** Next.js: use SEO URL-prefix routing instead of cookie mode. */
  seo?: boolean;
  /** With seo: automatically move routes under app/[locale] (guarded). */
  move?: boolean;
}

/**
 * Detect project framework from package.json dependencies.
 */
function detectFramework(projectRoot: string): "nextjs" | "react" {
  const pkgPath = resolve(projectRoot, "package.json");
  if (!existsSync(pkgPath)) {
    return "react";
  }
  try {
    const pkg = JSON.parse(readFileSync(pkgPath, "utf-8"));
    const deps = { ...pkg.dependencies, ...pkg.devDependencies };
    if (deps.next) return "nextjs";
  } catch {
    // ignore
  }
  return "react";
}

/** An existing `<base>` module in any flavour, else the default path for this project's language. */
function moduleFile(dir: string, base: string, ts: boolean): string {
  for (const ext of ["ts", "tsx", "js", "jsx", "mjs"]) {
    const p = resolve(dir, `${base}.${ext}`);
    if (existsSync(p)) return p;
  }
  return resolve(dir, `${base}.${ts ? "ts" : "js"}`);
}

/** POSIX-style relative path for imports and messages. */
function relPosix(from: string, to: string): string {
  return relative(from, to).split("\\").join("/");
}

/**
 * Add the config's missing locales to an existing module's `locales` array, in
 * place — locales added after setup used to stay unwired (audit C3-10). Only
 * ever ADDS: a brownfield app's own locales are kept and reported, never removed
 * (R11 review). Written with a backup + re-parse.
 */
function syncLocales(
  projectRoot: string,
  path: string,
  locales: string[],
  created: string[],
  skipped: string[],
): void {
  const label = relPosix(projectRoot, path);
  const source = readFileSync(path, "utf-8");
  const r = syncLocaleArray(source, locales);
  if (!r) {
    // `defineRouting({ locales })` with locales imported from ./locales: that
    // module is synced instead.
    // (./locales, ./locales.ts, @/i18n/locales, …)
    if (!/from\s+["'][^"']*\blocales(?:\.[cm]?[jt]sx?)?["']/.test(source)) {
      skipped.push(`${label} — couldn't find its locales list; make sure it lists ${locales.join(", ")}.`);
    }
    return;
  }
  if (r.changed) {
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    const outcome = safeWriteFile(path, r.output, {
      backupPath: resolve(projectRoot, ".transia-backup", "locales", stamp, label),
    });
    if (outcome === "written") created.push(`${label} (added: ${locales.filter((l) => !findInArray(source, l)).join(", ")})`);
    else skipped.push(`${label} — couldn't add the new locales safely; add ${locales.join(", ")} by hand.`);
  }
  if (r.extra.length > 0) {
    skipped.push(
      `${label} also lists ${r.extra.join(", ")}, which transia.config.json doesn't — kept as is (translate won't produce ${r.extra.length === 1 ? "it" : "them"}).`,
    );
  }
}

/** Is `locale` already one of the file's `locales` entries? */
function findInArray(source: string, locale: string): boolean {
  return syncLocaleArray(source, [locale])?.changed === false;
}

/** Sync every existing i18n/locales.* and i18n/routing.* (a mode switch may leave both). */
function syncExistingLocaleModules(
  projectRoot: string,
  i18nDir: string,
  locales: string[],
  created: string[],
  skipped: string[],
): void {
  for (const base of ["locales", "routing"]) {
    for (const ext of ["ts", "tsx", "js", "jsx", "mjs"]) {
      const p = resolve(i18nDir, `${base}.${ext}`);
      if (existsSync(p)) syncLocales(projectRoot, p, locales, created, skipped);
    }
  }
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

/**
 * Check if a package is already installed.
 */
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

// --- Next.js + next-intl setup ---

function setupNextIntl(
  projectRoot: string,
  config: import("../state/schema.js").TransiaConfig,
  pm: PackageManager,
  options: SetupOptions,
): { installed: string[]; created: string[]; skipped: string[] } {
  const installed: string[] = [];
  const created: string[] = [];
  const skipped: string[] = [];
  const allLocales = [config.sourceLocale, ...config.targetLocales];

  // 1. Install next-intl if not present
  if (!isInstalled(projectRoot, "next-intl")) {
    const spinner = ora("Installing next-intl...").start();
    try {
      runInstall(pm, ["next-intl"], projectRoot, !!options.verbose);
      spinner.succeed("Installed next-intl");
      installed.push("next-intl");
    } catch (error) {
      spinner.fail("Failed to install next-intl");
      throw new TransiaError(
        ExitCode.GENERAL_ERROR,
        `Failed to install next-intl: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  } else {
    logger.info("next-intl already installed, skipping.");
  }

  const timestamp = new Date().toISOString().replace(/[:.]/g, "-");
  const backupDir = resolve(projectRoot, ".transia-backup", timestamp);
  const rel = (p: string) => relative(projectRoot, p);
  const backupAndRemove = (p: string): void => {
    const dest = resolve(backupDir, rel(p));
    mkdirSync(dirname(dest), { recursive: true });
    copyFileSync(p, dest);
    unlinkSync(p);
  };

  // 2. Cookie-mode i18n config: a request config that reads the locale from a
  //    cookie, and a locales module. No routing.ts, no middleware.ts — the old
  //    prefix middleware 404'd every route because pages were never moved under
  //    app/[locale]/. Cookie mode keeps pages exactly where they are.
  const ts = isTypeScriptProject(projectRoot);
  const i18nDir = resolve(projectRoot, "i18n");
  mkdirSync(i18nDir, { recursive: true });
  const requestPath = moduleFile(i18nDir, "request", ts);
  const requestRel = relPosix(projectRoot, requestPath);
  const requestSrc = cookieRequestConfig(config.sourceLocale, allLocales, config.output.path);
  const existingRequest = existsSync(requestPath) ? readFileSync(requestPath, "utf-8") : null;
  if (existingRequest === null) {
    writeFileSync(requestPath, requestSrc, "utf-8");
    created.push(requestRel);
  } else if (
    existingRequest.includes("requestLocale") ||
    existingRequest.includes("./routing")
  ) {
    // Migrate an old prefix-mode request config to cookie mode (backup first).
    const outcome = safeWriteFile(requestPath, requestSrc, {
      backupPath: resolve(backupDir, rel(requestPath)),
    });
    if (outcome === "written") created.push(`${requestRel} (migrated prefix → cookie mode)`);
  }
  const localesPath = moduleFile(i18nDir, "locales", ts);
  if (!existsSync(localesPath)) {
    writeFileSync(localesPath, localesModule(config.sourceLocale, allLocales, ts), "utf-8");
    created.push(relPosix(projectRoot, localesPath));
  }
  syncExistingLocaleModules(projectRoot, i18nDir, allLocales, created, skipped);

  // 2b. Remove a stale next-intl prefix middleware (it 404s in cookie mode).
  // Next 16 renamed middleware to proxy (and setup --seo writes proxy.ts), so a
  // switch back to cookie mode must look at both, in any JS/TS flavour.
  const middlewareCandidates = ["", "src"].flatMap((dir) =>
    ["middleware", "proxy"].flatMap((base) =>
      ["ts", "js", "mjs"].map((ext) => resolve(projectRoot, dir, `${base}.${ext}`)),
    ),
  );
  // A project with app/[locale] is in SEO prefix mode: its middleware/proxy is
  // what makes those routes work — removing it would 404 every page.
  const hasLocaleSegment = ["app", join("src", "app")].some((d) =>
    existsSync(resolve(projectRoot, d, "[locale]")),
  );
  for (const mw of middlewareCandidates) {
    if (!existsSync(mw)) continue;
    if (hasLocaleSegment) {
      skipped.push(
        `${rel(mw)} kept — this project routes through app/[locale] (SEO prefix mode). Run \`transia setup --seo\` (or set "routing": "prefix") instead of cookie mode.`,
      );
      continue;
    }
    const mwSrc = readFileSync(mw, "utf-8");
    // Audit BS-2: only a PURE next-intl prefix middleware is removed. A substring
    // match also hit Supabase's createMiddlewareClient / combined auth middleware
    // and silently disabled the app's auth protection.
    if (isPureNextIntlMiddleware(mwSrc)) {
      backupAndRemove(mw);
      created.push(`${rel(mw)} (removed — cookie mode needs no middleware; backed up)`);
    } else {
      skipped.push(
        `${rel(mw)} exists — if it adds next-intl prefix routing, remove it (cookie mode needs no middleware).`,
      );
    }
  }

  // 3. Messages directory with a catalog for EVERY configured locale (empty until
  //    translate fills it): the app must load any locale before the first
  //    translate — prefix mode prerenders /es at build time (R11).
  const messagesDir = resolve(projectRoot, config.output.path);
  mkdirSync(messagesDir, { recursive: true });
  for (const locale of allLocales) {
    const catalogPath = resolve(messagesDir, `${locale}.json`);
    if (!existsSync(catalogPath)) {
      writeFileSync(catalogPath, "{}\n", "utf-8");
      created.push(`${config.output.path}/${locale}.json`);
    }
  }

  // 4. Wrap the root layout with NextIntlClientProvider (safe: backup + re-parse;
  //    skip with instructions if the layout isn't the standard shape).
  const layoutPath = findRootLayout(projectRoot);
  if (layoutPath) {
    const result = wrapLayoutForNextIntl(readFileSync(layoutPath, "utf-8"));
    if (result.wrapped) {
      const outcome = safeWriteFile(layoutPath, result.output, {
        backupPath: resolve(backupDir, rel(layoutPath)),
      });
      if (outcome === "written") {
        created.push(`${rel(layoutPath)} (wrapped with NextIntlClientProvider)`);
      } else {
        skipped.push(`${rel(layoutPath)} — transform did not re-parse; wrap it manually.`);
      }
    } else {
      skipped.push(
        `${rel(layoutPath)} — ${result.reason}. Wrap the <body> children in <NextIntlClientProvider messages={messages}> (with a server-side getLocale/getMessages) yourself.`,
      );
    }
  } else {
    skipped.push("Root layout not found — add NextIntlClientProvider to app/layout.tsx manually.");
  }

  // 5. Add the next-intl plugin to next.config (safe).
  const nextConfigPath = findNextConfig(projectRoot);
  if (nextConfigPath) {
    const current = readFileSync(nextConfigPath, "utf-8");
    const r = addNextIntlPlugin(current, `./${requestRel}`);
    if (r.changed) {
      const outcome = safeWriteFile(nextConfigPath, r.output, {
        backupPath: resolve(backupDir, rel(nextConfigPath)),
      });
      if (outcome === "written") {
        created.push(`${rel(nextConfigPath)} (next-intl plugin added)`);
      } else {
        skipped.push(`${rel(nextConfigPath)} — plugin edit did not re-parse; add it manually.`);
      }
    } else if (!r.alreadyInstalled) {
      skipped.push(
        `${rel(nextConfigPath)} — wrap your config export in createNextIntlPlugin("./${requestRel}") manually.`,
      );
    }
  } else {
    skipped.push("next.config not found — add the next-intl plugin manually.");
  }

  return { installed, created, skipped };
}

// --- Next.js + next-intl SEO prefix-mode setup ---

function git(projectRoot: string, args: string[]): string {
  return execFileSync("git", args, { cwd: projectRoot, encoding: "utf-8" });
}

function isCleanGitTree(projectRoot: string): boolean {
  try {
    return git(projectRoot, ["status", "--porcelain"]).trim() === "";
  } catch {
    return false; // not a git repo (or git missing) — we need git for rollback
  }
}

function hasPathAlias(projectRoot: string): boolean {
  for (const name of ["tsconfig.json", "jsconfig.json"]) {
    const p = resolve(projectRoot, name);
    if (!existsSync(p)) continue;
    try {
      const json = JSON.parse(readFileSync(p, "utf-8"));
      const paths = json?.compilerOptions?.paths;
      if (paths && Object.keys(paths).some((k) => k.startsWith("@/"))) return true;
    } catch {
      // ignore malformed tsconfig
    }
  }
  return false;
}

/**
 * Default runBuild: run the project's Next.js build. Returns true on success.
 * Injected in tests (a real `next build` can't run against a fixture).
 */
function runNextBuild(projectRoot: string, pm: PackageManager, verbose: boolean): boolean {
  const args = pm === "npm" || pm === "bun" ? ["run", "build"] : ["build"];
  try {
    const run = spawnCommand(pm, args);
    execFileSync(run.file, run.args, { cwd: projectRoot, stdio: verbose ? "inherit" : "pipe", shell: run.shell });
    return true;
  } catch {
    return false;
  }
}

/**
 * Move whatever is still at `to` back to `from` (files git didn't restore —
 * e.g. git-ignored ones `git mv` carried along), merging into an existing `from`
 * directory and never overwriting a file git already restored. Then drop `to`
 * directories left empty.
 */
function moveBackLeftovers(to: string, from: string): void {
  if (!existsSync(to)) return;
  if (!existsSync(from)) {
    mkdirSync(dirname(from), { recursive: true });
    renameSync(to, from);
    return;
  }
  if (statSync(to).isDirectory() && statSync(from).isDirectory()) {
    for (const name of readdirSync(to)) moveBackLeftovers(resolve(to, name), resolve(from, name));
    if (readdirSync(to).length === 0) rmdirSync(to);
  }
}

/** Import sources a generated next-intl prefix middleware may use. */
function isNextIntlMiddlewareImport(source: string): boolean {
  return (
    source === "next-intl/middleware" ||
    source === "next-intl" ||
    source === "next-intl/routing" ||
    source === "next/server" ||
    // the routing / navigation module, with or without an extension
    /(^|\/)(i18n\/)?(routing|navigation)(\.[cm]?[jt]sx?)?$/.test(source) ||
    // next-intl v3's locale config — only as a RELATIVE module, never an alias
    // like "@/lib/config" (which could be anything)
    /^\.{1,2}\/(i18n\/)?config(\.[cm]?[jt]sx?)?$/.test(source)
  );
}

function unwrapTs(node: any): any {
  while (node && (node.type === "TSAsExpression" || node.type === "TSSatisfiesExpression")) node = node.expression;
  return node;
}

/** Plain data only — literals, references, objects/arrays of them. No calls, no functions. */
function isPlainData(node: any): boolean {
  if (!node) return false;
  switch (node.type) {
    case "StringLiteral":
    case "NumericLiteral":
    case "BooleanLiteral":
    case "NullLiteral":
    case "Identifier":
      return true;
    case "TemplateLiteral":
      return node.expressions.length === 0;
    case "MemberExpression":
      return !node.computed && isPlainData(node.object);
    case "ArrayExpression":
      return node.elements.every((e: any) => e !== null && isPlainData(e));
    case "ObjectExpression":
      return node.properties.every(
        (p: any) =>
          (p.type === "ObjectProperty" && !p.computed && isPlainData(p.value)) ||
          (p.type === "SpreadElement" && isPlainData(p.argument)),
      );
    case "TSAsExpression":
    case "TSSatisfiesExpression":
      return isPlainData(node.expression);
    default:
      return false;
  }
}

/**
 * True only for a middleware that does nothing but next-intl prefix routing (the
 * file Transia's SEO mode writes, or the documented next-intl one): every import
 * is next-intl / next/server / the routing module; the default export is
 * `createMiddleware(<plain data>)` — directly or via `const m = createMiddleware(…)`
 * — where `createMiddleware` is the default import from next-intl/middleware; and
 * `export const config` is a plain object. Anything else (auth, redirects, a
 * wrapper like `chain(…)`, code in config) means the file is the user's — keep it.
 */
function isPureNextIntlMiddleware(src: string): boolean {
  let ast;
  try {
    ast = parseModule(src, { sourceType: "module", plugins: ["typescript", "jsx"] });
  } catch {
    return false;
  }
  let createMiddlewareName: string | null = null;
  for (const stmt of ast.program.body) {
    if (stmt.type !== "ImportDeclaration") continue;
    if (!isNextIntlMiddlewareImport(stmt.source.value)) return false;
    // A side-effect import (`import "./env"`) runs user code — not pure.
    if (stmt.specifiers.length === 0 && !stmt.source.value.startsWith("next-intl")) return false;
    if (stmt.source.value === "next-intl/middleware") {
      const def = stmt.specifiers.find((s: any) => s.type === "ImportDefaultSpecifier");
      if (def) createMiddlewareName = def.local.name;
    }
  }
  if (!createMiddlewareName) return false;

  const isNextIntlCall = (n: any): boolean =>
    n?.type === "CallExpression" &&
    n.callee.type === "Identifier" &&
    n.callee.name === createMiddlewareName &&
    n.arguments.every(isPlainData);

  const middlewareBindings = new Set<string>();
  let exportsDefault = false;
  for (const stmt of ast.program.body) {
    const s: any = stmt;
    if (s.type === "ImportDeclaration") continue;
    if (s.type === "VariableDeclaration") {
      for (const v of s.declarations) {
        if (v.id.type !== "Identifier") return false;
        if (isNextIntlCall(v.init)) middlewareBindings.add(v.id.name);
        else if (!isPlainData(v.init)) return false;
      }
      continue;
    }
    if (s.type === "ExportDefaultDeclaration") {
      const d = s.declaration;
      if (isNextIntlCall(d) || (d.type === "Identifier" && middlewareBindings.has(d.name))) {
        exportsDefault = true;
        continue;
      }
      return false;
    }
    if (s.type === "ExportNamedDeclaration") {
      const d = s.declaration;
      const onlyPlainConfig =
        d?.type === "VariableDeclaration" &&
        d.declarations.every(
          (v: any) =>
            v.id.type === "Identifier" &&
            v.id.name === "config" &&
            unwrapTs(v.init)?.type === "ObjectExpression" &&
            isPlainData(v.init),
        );
      if (onlyPlainConfig) continue;
      return false;
    }
    return false;
  }
  return exportsDefault;
}

/**
 * Guarded automated move of routes under app/[locale]/ (opt-in `--move`).
 * Requires a clean git tree, executes the move plan, transforms the moved root
 * layout, verifies with `next build`, and rolls everything back via git if the
 * build fails. Relative-import breakage (projects without a `@/*` alias) is
 * caught by the build-verify + rollback rather than rewritten.
 */
function runGuardedMove(
  projectRoot: string,
  appDirRel: string,
  layoutRoutingImport: string,
  scaffoldArtifacts: string[],
  runBuild: (projectRoot: string) => boolean,
): { created: string[]; skipped: string[] } {
  const created: string[] = [];
  const skipped: string[] = [];

  const appAbs = resolve(projectRoot, appDirRel);
  const entries = readdirSync(appAbs, { withFileTypes: true }).map((d) => ({
    name: d.name,
    isDir: d.isDirectory(),
  }));
  const plan = computeMovePlan(entries, appDirRel);
  if (plan.move.length === 0) {
    skipped.push(`${appDirRel} has nothing to move under [locale].`);
    return { created, skipped };
  }

  if (!hasPathAlias(projectRoot)) {
    skipped.push(
      "No `@/*` path alias detected — relative imports may break when files move. If `next build` fails, the move is rolled back automatically; then use the guided (non---move) steps.",
    );
  }
  // `git mv` relocates whole directories, so git-ignored files inside a moved
  // route folder (e.g. a local scratch file) are physically moved and cannot be
  // restored from git on rollback. Warn rather than silently risk them.
  skipped.push(
    "Note: --move uses `git mv`, which relocates git-ignored files inside moved route folders too (they can't be restored from git on rollback).",
  );

  const localeDir = resolve(appAbs, "[locale]");
  // Audit BS-6: a partially migrated project may already have app/[locale]
  // (computeMovePlan skips it). Rollback must never delete what it didn't create.
  const localeDirExisted = existsSync(localeDir);
  const writtenFiles: string[] = [];

  // `git mv a b` NESTS a into b when b exists (app/[locale]/about/about), and a
  // rollback merge would then move the user's own files around. Refuse up
  // front, before touching anything (R2b review).
  const collisions = plan.moves.filter((m) => existsSync(resolve(projectRoot, m.to)));
  if (collisions.length > 0) {
    throw new TransiaError(
      ExitCode.GENERAL_ERROR,
      `--move aborted: ${collisions.map((m) => m.to).join(", ")} already exists. Merge those routes by hand, then re-run.`,
    );
  }

  const rollback = (): void => {
    try {
      git(projectRoot, ["reset", "--hard", "HEAD"]);
    } catch {
      /* best effort */
    }
    // `git mv` physically moved git-ignored files too; reset doesn't bring them
    // back. Move anything still under a move target back to where it came from.
    for (const m of [...plan.moves].reverse()) {
      try {
        moveBackLeftovers(resolve(projectRoot, m.to), resolve(projectRoot, m.from));
      } catch (error) {
        // Best effort: keep rolling back the rest, and say what's left over.
        logger.warn(
          `Rollback could not move ${m.to} back to ${m.from}: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
    // Remove untracked scaffold artifacts and files this run wrote. We avoid
    // `git clean` with a "[locale]" pathspec because the brackets are a glob
    // character class, not a literal.
    for (const p of [...scaffoldArtifacts, ...writtenFiles]) {
      try {
        rmSync(p, { recursive: true, force: true });
      } catch {
        /* ignore */
      }
    }
    if (!localeDirExisted) rmSync(localeDir, { recursive: true, force: true });
  };

  try {
    mkdirSync(localeDir, { recursive: true });
    for (const m of plan.moves) {
      git(projectRoot, ["mv", m.from, m.to]);
    }

    // Transform the moved root layout into a [locale] layout.
    // layout.js too: create-next-app --js (audit C3-4).
    const movedLayout = ["layout.tsx", "layout.jsx", "layout.js"]
      .map((n) => resolve(localeDir, n))
      .find((p) => existsSync(p));
    if (movedLayout) {
      const result = transformLayoutForPrefix(readFileSync(movedLayout, "utf-8"), layoutRoutingImport);
      if (result.wrapped) {
        writeFileSync(movedLayout, result.output, "utf-8");
        created.push(`${appDirRel}/[locale]/${basename(movedLayout)} (moved + adapted for next-intl)`);
      } else {
        skipped.push(
          `${appDirRel}/[locale]/layout — ${result.reason}. Adapt it for next-intl (read locale from params, set <html lang>, wrap with NextIntlClientProvider).`,
        );
      }
    } else {
      // No root layout existed; drop in the template so [locale] has one.
      const ts = isTypeScriptProject(projectRoot);
      const layoutName = ts ? "layout.tsx" : "layout.js";
      const layoutPath = resolve(localeDir, layoutName);
      writeFileSync(layoutPath, localeLayoutTemplate(layoutRoutingImport, ts), "utf-8");
      writtenFiles.push(layoutPath);
      created.push(`${appDirRel}/[locale]/${layoutName}`);
    }

    if (!runBuild(projectRoot)) {
      rollback();
      throw new TransiaError(
        ExitCode.GENERAL_ERROR,
        "`next build` failed after the move — rolled everything back. Use `transia setup --seo` (without --move) and follow the guided checklist.",
      );
    }

    created.push(`${appDirRel}/[locale]/ (routes moved: ${plan.move.join(", ")})`);
    return { created, skipped };
  } catch (error) {
    if (error instanceof TransiaError) throw error;
    rollback();
    throw new TransiaError(
      ExitCode.GENERAL_ERROR,
      `The move failed and was rolled back: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

/**
 * next-intl SEO prefix-mode setup: scaffold routing/navigation/request +
 * middleware(proxy) + an app/[locale] layout, add the next-intl plugin, and
 * either print a guided move checklist (default) or perform the guarded
 * automated move (`--move`). The default path never moves routes or clobbers
 * existing files.
 */
export function setupNextIntlPrefix(
  projectRoot: string,
  config: import("../state/schema.js").TransiaConfig,
  pm: PackageManager,
  options: SetupOptions,
  runBuild?: (projectRoot: string) => boolean,
): { installed: string[]; created: string[]; skipped: string[] } {
  const installed: string[] = [];
  const created: string[] = [];
  const skipped: string[] = [];
  const allLocales = [config.sourceLocale, ...config.targetLocales];

  // Every page already under [locale] (incl. the next-intl docs' root layout +
  // not-found pattern): --move has nothing to move, so it needs no clean tree
  // and must not try to move the root layout (cycle-4 review).
  const appRelPre = existsSync(resolve(projectRoot, "src", "app")) ? "src/app" : "app";
  const alreadyMoved =
    !!options.move &&
    existsSync(resolve(projectRoot, appRelPre, "[locale]")) &&
    !routesOutsideLocale(resolve(projectRoot, appRelPre));

  // --move preconditions, checked BEFORE any writes so the clean-tree gate is
  // meaningful and rollback (`git reset --hard`) can't uninstall dependencies.
  if (options.move && !alreadyMoved) {
    if (!isInstalled(projectRoot, "next-intl")) {
      throw new TransiaError(
        ExitCode.CONFIG_ERROR,
        "--move needs next-intl already installed. Run `transia setup --seo` first (installs + scaffolds), then re-run with --move.",
      );
    }
    if (!isCleanGitTree(projectRoot)) {
      throw new TransiaError(
        ExitCode.GENERAL_ERROR,
        "--move needs a clean git tree (so it can roll back). Commit or stash your changes and re-run.",
      );
    }
    // A move target that already exists would make `git mv` nest the route. Refuse
    // HERE — before any scaffold is written — so the tree stays clean for the
    // re-run the message asks for (R2b re-review).
    const appRel = existsSync(resolve(projectRoot, "src", "app")) ? "src/app" : "app";
    const appAbsPre = resolve(projectRoot, appRel);
    if (existsSync(appAbsPre)) {
      const pre = computeMovePlan(
        readdirSync(appAbsPre, { withFileTypes: true }).map((d) => ({ name: d.name, isDir: d.isDirectory() })),
        appRel,
      );
      const collisions = pre.moves.filter((m) => existsSync(resolve(projectRoot, m.to)));
      if (collisions.length > 0) {
        throw new TransiaError(
          ExitCode.GENERAL_ERROR,
          `--move aborted: ${collisions.map((m) => m.to).join(", ")} already exists. Merge those routes by hand, then re-run.`,
        );
      }
    }
  }

  // 1. Install next-intl if needed.
  if (!isInstalled(projectRoot, "next-intl")) {
    const spinner = ora("Installing next-intl...").start();
    try {
      runInstall(pm, ["next-intl"], projectRoot, !!options.verbose);
      spinner.succeed("Installed next-intl");
      installed.push("next-intl");
    } catch (error) {
      spinner.fail("Failed to install next-intl");
      throw new TransiaError(
        ExitCode.GENERAL_ERROR,
        `Failed to install next-intl: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  } else {
    logger.info("next-intl already installed, skipping.");
  }

  // Next major -> middleware.ts vs proxy.ts; app under src/?
  let nextMajor: number | null = null;
  try {
    nextMajor = nextMajorFromPackage(
      JSON.parse(readFileSync(resolve(projectRoot, "package.json"), "utf-8")),
    );
  } catch {
    nextMajor = null;
  }
  const ts = isTypeScriptProject(projectRoot);
  // middleware.ts / proxy.ts — .js in a JavaScript project (C3-4).
  const mwFile = ts ? middlewareFilename(nextMajor) : middlewareFilename(nextMajor).replace(/\.ts$/, ".js");
  const srcApp = existsSync(resolve(projectRoot, "src", "app"));
  const appDirRel = srcApp ? "src/app" : "app";
  const layoutRoutingImport = srcApp ? "../../../i18n/routing" : "../../i18n/routing";
  // i18n always lives at <root>/i18n. Next discovers middleware/proxy next to the
  // app: at <root> for a root app, under src/ for a src/app project. The routing
  // import is relative to the middleware's location: `./i18n/routing` from root,
  // `../i18n/routing` from src/ (src/<mw> -> ../i18n = <root>/i18n).
  const mwDir = srcApp ? resolve(projectRoot, "src") : projectRoot;
  const mwRoutingImport = srcApp ? "../i18n/routing" : "./i18n/routing";

  const artifacts: string[] = [];
  const writeNew = (absPath: string, contents: string, label: string): void => {
    if (existsSync(absPath)) return;
    mkdirSync(dirname(absPath), { recursive: true });
    writeFileSync(absPath, contents, "utf-8");
    created.push(label);
    artifacts.push(absPath);
  };

  // 2. i18n modules at <root>/i18n.
  const i18nDir = resolve(projectRoot, "i18n");
  const routingPath = moduleFile(i18nDir, "routing", ts);
  if (!existsSync(routingPath)) {
    writeNew(routingPath, routingModule(config.sourceLocale, allLocales, "as-needed"), relPosix(projectRoot, routingPath));
  }
  syncExistingLocaleModules(projectRoot, i18nDir, allLocales, created, skipped);
  const navigationPath = moduleFile(i18nDir, "navigation", ts);
  writeNew(navigationPath, navigationModule(), relPosix(projectRoot, navigationPath));
  const requestPath = moduleFile(i18nDir, "request", ts);
  const requestRel = relPosix(projectRoot, requestPath);
  if (!existsSync(requestPath)) {
    writeNew(requestPath, prefixRequestConfig(config.output.path), requestRel);
  } else if (!/await\s+requestLocale\b/.test(readFileSync(requestPath, "utf-8"))) {
    // (Transia's own prefix request.ts already reads it — no note for that.)
    skipped.push(`${requestRel} exists — ensure it reads \`requestLocale\` (prefix mode), not a cookie.`);
  }

  // 3. middleware.ts (Next <=15) / proxy.ts (Next >=16), next to the app
  //    (project root, or src/ for a src/app project so Next discovers it).
  //    Guided mode writes it only once no route is left to move: the locale
  //    middleware makes every page outside app/[locale] 404 — and init's SEO
  //    answer now leads the default guided flow here (follow-ups review).
  //    --move writes it inside its guarded, build-verified, rolled-back move.
  const mwPath = resolve(mwDir, mwFile);
  const mwRel = relative(projectRoot, mwPath);
  const anyMiddleware = ["middleware", "proxy"].some((b) =>
    ["ts", "js", "mjs"].some((e) => existsSync(resolve(mwDir, `${b}.${e}`))),
  );
  const appDirAbs = resolve(projectRoot, appDirRel);
  const routesToMove = !options.move && existsSync(appDirAbs) && routesOutsideLocale(appDirAbs);
  if (!anyMiddleware && routesToMove) {
    skipped.push(
      `${mwRel} not written yet — your routes aren't under ${appDirRel}/[locale], and the locale ${mwFile.startsWith("proxy") ? "proxy" : "middleware"} would make every page 404. ` +
        "Move them (checklist below), then run `transia setup --seo` again to add it.",
    );
  } else if (!anyMiddleware) {
    mkdirSync(dirname(mwPath), { recursive: true });
    writeFileSync(mwPath, middlewareSource(mwRoutingImport), "utf-8");
    created.push(mwRel);
    artifacts.push(mwPath);
  } else {
    const existing = ["middleware", "proxy"]
      .flatMap((b) => ["ts", "js", "mjs"].map((e) => resolve(mwDir, `${b}.${e}`)))
      .filter((f) => existsSync(f));
    // (Transia's own middleware already calls it — no note for that.)
    const isNextIntl = (src: string) => /from\s+["']next-intl\/middleware["']/.test(src) && /createMiddleware\s*\(/.test(src);
    if (!existing.some((f) => isNextIntl(readFileSync(f, "utf-8")))) {
      skipped.push(`${mwRel} (or an existing middleware/proxy) — ensure it calls createMiddleware(routing).`);
    }
  }

  // 4. messages dir + a catalog for EVERY configured locale (empty until translate
  //    fills it): `next build` prerenders /es and loads es.json — without it a
  //    setup --seo --move before the first translate failed and rolled back (R11).
  const messagesDir = resolve(projectRoot, config.output.path);
  mkdirSync(messagesDir, { recursive: true });
  for (const locale of allLocales) {
    const catalogPath = resolve(messagesDir, `${locale}.json`);
    if (!existsSync(catalogPath)) {
      writeFileSync(catalogPath, "{}\n", "utf-8");
      created.push(`${config.output.path}/${locale}.json`);
      artifacts.push(catalogPath);
    }
  }

  // 5. next.config: add the next-intl plugin.
  const nextConfigPath = findNextConfig(projectRoot);
  if (nextConfigPath) {
    const current = readFileSync(nextConfigPath, "utf-8");
    const r = addNextIntlPlugin(current, `./${requestRel}`);
    if (r.changed) {
      const backupPath = resolve(
        projectRoot,
        ".transia-backup",
        "next-config",
        relative(projectRoot, nextConfigPath),
      );
      const outcome = safeWriteFile(nextConfigPath, r.output, { backupPath });
      if (outcome === "written") {
        created.push(`${relative(projectRoot, nextConfigPath)} (next-intl plugin added)`);
        // Track the backup so a --move rollback removes it too; otherwise the
        // untracked backup would leave the tree dirty and trap the next --move.
        artifacts.push(backupPath, backupPath + WRITTEN_SUFFIX);
      }
    } else if (!r.alreadyInstalled) {
      skipped.push(
        `${relative(projectRoot, nextConfigPath)} — wrap your config in createNextIntlPlugin("./${requestRel}") manually.`,
      );
    }
  } else {
    skipped.push("next.config not found — add the next-intl plugin manually.");
  }

  const appAbs = resolve(projectRoot, appDirRel);

  // 5b. hreflang helper + localized sitemap (needs an absolute origin).
  if (config.siteUrl) {
    const metadataPath = moduleFile(i18nDir, "metadata", ts);
    writeNew(metadataPath, metadataHelperModule(config.siteUrl, ts), relPosix(projectRoot, metadataPath));
    const sitemapImportBase = srcApp ? "../../i18n" : "../i18n";
    const sitemapPath = moduleFile(appAbs, "sitemap", ts);
    const sitemapRel = relPosix(projectRoot, sitemapPath);
    if (existsSync(sitemapPath)) {
      // (Transia's own sitemap already lists the alternates — no note for that.)
      if (!/alternates\s*:\s*\{[\s\S]*?languages/.test(readFileSync(sitemapPath, "utf-8"))) {
        skipped.push(`${sitemapRel} exists — add per-locale alternates.languages yourself.`);
      }
    } else {
      writeNew(
        sitemapPath,
        sitemapModule(config.siteUrl, `${sitemapImportBase}/routing`, `${sitemapImportBase}/navigation`, ts),
        sitemapRel,
      );
    }
  } else {
    skipped.push(
      'Set "siteUrl" in transia.config.json to generate a localized sitemap + an hreflang getAlternates() helper.',
    );
  }

  // 6a. --move: guarded automated restructure (transforms the real root layout).
  if (options.move) {
    if (!existsSync(appAbs)) {
      skipped.push(`${appDirRel} not found — nothing to move.`);
      return { installed, created, skipped };
    }
    if (alreadyMoved) {
      skipped.push(`Routes are already under ${appDirRel}/[locale] — nothing to move.`);
      return { installed, created, skipped };
    }
    const build = runBuild ?? ((root: string) => runNextBuild(root, pm, !!options.verbose));
    const moveResult = runGuardedMove(projectRoot, appDirRel, layoutRoutingImport, artifacts, build);
    created.push(...moveResult.created);
    skipped.push(...moveResult.skipped);
    return { installed, created, skipped };
  }

  // 6b. Default (no --move): print the guided move checklist. Never move routes,
  //     never clobber. Only scaffold the [locale] layout template when there is
  //     NO root layout to move — otherwise the printed `git mv app/layout.tsx
  //     app/[locale]/layout.tsx` would collide with a template we just wrote.
  const rootLayoutName = ["layout.tsx", "layout.jsx", "layout.js"].find((n) => existsSync(resolve(appAbs, n)));
  const hasRootLayout = !!rootLayoutName;
  if (!hasRootLayout) {
    const layoutName = ts ? "layout.tsx" : "layout.js";
    writeNew(
      resolve(appAbs, "[locale]", layoutName),
      localeLayoutTemplate(layoutRoutingImport, ts),
      `${appDirRel}/[locale]/${layoutName}`,
    );
  }

  if (existsSync(appAbs)) {
    const entries = readdirSync(appAbs, { withFileTypes: true }).map((d) => ({
      name: d.name,
      isDir: d.isDirectory(),
    }));
    const plan = computeMovePlan(entries, appDirRel);
    // Only while real pages/route handlers sit outside [locale] (a root layout
    // or not-found next to a finished [locale] is a valid next-intl layout).
    if (plan.move.length > 0 && routesOutsideLocale(appAbs)) {
      const adaptNote = hasRootLayout
        ? `\n      Then adapt the moved ${appDirRel}/[locale]/${rootLayoutName} for next-intl (read \`locale\` from params, set <html lang>, wrap with <NextIntlClientProvider>).`
        : "";
      skipped.push(
        "To finish prefix routing, move your routes under [locale] (commit/clean first), then run `next build`:\n" +
          plan.gitMvCommands.map((c) => "      " + c).join("\n") +
          adaptNote +
          "\n      Heads-up: `git mv` relocates whole directories, so any git-ignored files inside moved route folders move too." +
          `\n      Then re-run \`transia setup --seo\` to add the ${mwFile.startsWith("proxy") ? "proxy" : "middleware"}.` +
          "\n      (or re-run `transia setup --seo --move` to do all of this automatically with a build-verify rollback)",
      );
    }
  }

  return { installed, created, skipped };
}

/** Set `routing` in transia.config.json, editing only that key of the raw JSON. */
function persistRouting(projectRoot: string, routing: "cookie" | "prefix"): void {
  const configPath = resolve(projectRoot, "transia.config.json");
  try {
    const raw = JSON.parse(readFileSync(configPath, "utf-8"));
    raw.routing = routing;
    writeFileSync(configPath, JSON.stringify(raw, null, 2) + "\n", "utf-8");
  } catch (error) {
    logger.warn(
      `Could not record "routing": "${routing}" in transia.config.json (${error instanceof Error ? error.message : String(error)}) — add it by hand.`,
    );
  }
}

function findRootLayout(projectRoot: string): string | null {
  const candidates = [
    "src/app/layout.tsx",
    "src/app/layout.jsx",
    "src/app/layout.js", // create-next-app --js (R5a review)
    "app/layout.tsx",
    "app/layout.jsx",
    "app/layout.js",
  ];
  for (const name of candidates) {
    const full = resolve(projectRoot, name);
    if (existsSync(full)) return full;
  }
  return null;
}

function findNextConfig(projectRoot: string): string | null {
  const candidates = [
    "next.config.ts",
    "next.config.mjs",
    "next.config.js",
  ];
  for (const name of candidates) {
    const full = resolve(projectRoot, name);
    if (existsSync(full)) return full;
  }
  return null;
}

// --- React + i18next setup ---

function setupI18next(
  projectRoot: string,
  config: import("../state/schema.js").TransiaConfig,
  pm: PackageManager,
  options: SetupOptions,
): { installed: string[]; created: string[]; skipped: string[] } {
  const installed: string[] = [];
  const created: string[] = [];
  const skipped: string[] = [];
  const allLocales = [config.sourceLocale, ...config.targetLocales];

  // 1. Install i18next and react-i18next
  const packagesToInstall: string[] = [];
  if (!isInstalled(projectRoot, "i18next")) {
    packagesToInstall.push("i18next");
  }
  if (!isInstalled(projectRoot, "react-i18next")) {
    packagesToInstall.push("react-i18next");
  }
  if (!isInstalled(projectRoot, "i18next-browser-languagedetector")) {
    packagesToInstall.push("i18next-browser-languagedetector");
  }

  if (packagesToInstall.length > 0) {
    const spinner = ora(
      `Installing ${packagesToInstall.join(", ")}...`,
    ).start();
    try {
      runInstall(pm, packagesToInstall, projectRoot, !!options.verbose);
      spinner.succeed(`Installed ${packagesToInstall.join(", ")}`);
      installed.push(...packagesToInstall);
    } catch (error) {
      spinner.fail("Failed to install i18next packages");
      throw new TransiaError(
        ExitCode.GENERAL_ERROR,
        `Failed to install i18next: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  } else {
    logger.info("i18next packages already installed, skipping.");
  }

  // 2. Create i18n.ts config file
  const srcDir = resolve(projectRoot, "src");
  const i18nDirAbs = existsSync(srcDir) ? srcDir : projectRoot;
  const i18nConfigPath = moduleFile(i18nDirAbs, "i18n", isTypeScriptProject(projectRoot));
  const i18nRel = relPosix(projectRoot, i18nConfigPath);
  if (!existsSync(i18nConfigPath)) {
    // Catalog imports are relative to where i18n.* is actually written (C3-3).
    let catalogsRel = relPosix(i18nDirAbs, resolve(projectRoot, config.output.path));
    if (!catalogsRel.startsWith(".")) catalogsRel = `./${catalogsRel}`;
    writeFileSync(i18nConfigPath, generateI18nextConfig(config.sourceLocale, allLocales, catalogsRel), "utf-8");
    created.push(i18nRel);
  } else {
    const existing = readFileSync(i18nConfigPath, "utf-8");
    // Only a config that imports catalogs statically can be "missing" one; a
    // backend / dynamic import loads any locale (R11 review).
    const staticImports = /from\s+["'][^"']*\/translation\.json["']/.test(existing);
    const unwired = staticImports ? allLocales.filter((l) => !existing.includes(`/${l}/translation.json`)) : [];
    if (unwired.length > 0) {
      skipped.push(`${i18nRel} doesn't load ${unwired.join(", ")} — import their translation.json and add them to \`resources\`.`);
    }
  }

  // 3. Create locale directories with empty translation.json
  for (const locale of allLocales) {
    const localeDir = resolve(projectRoot, config.output.path, locale);
    const translationFile = resolve(localeDir, "translation.json");
    mkdirSync(localeDir, { recursive: true });
    if (!existsSync(translationFile)) {
      writeFileSync(translationFile, "{}\n", "utf-8");
      created.push(`${config.output.path}/${locale}/translation.json`);
    }
  }

  // 4. Inject i18n import into main entry file
  const entryFile = findReactEntry(projectRoot);
  if (entryFile) {
    const entrySource = readFileSync(entryFile, "utf-8");
    if (!entrySource.includes("./i18n") && !entrySource.includes("i18n.ts")) {
      // Add import at the top of the file, before other imports
      const i18nImport = 'import "./i18n";\n';
      const updatedEntry = i18nImport + entrySource;
      writeFileSync(entryFile, updatedEntry, "utf-8");
      const relativePath = entryFile.replace(projectRoot + "/", "");
      created.push(`${relativePath} (modified)`);
    }
  }

  return { installed, created, skipped };
}

function generateI18nextConfig(
  defaultLocale: string,
  locales: string[],
  /** Catalog dir relative to the i18n file (`./locales`, `../locales`). */
  catalogsRel: string,
): string {
  const imports: string[] = [];
  const resources: string[] = [];

  for (const locale of locales) {
    // A valid identifier for ANY tag: zh-Hant-TW → locale_zh_Hant_TW (C3-3).
    const varName = `locale_${locale.replace(/[^A-Za-z0-9]/g, "_")}`;
    imports.push(
      `import ${varName} from "${catalogsRel}/${locale}/translation.json";`,
    );
    resources.push(`    "${locale}": { translation: ${varName} },`);
  }

  return `import i18n from "i18next";
import { initReactI18next } from "react-i18next";
import LanguageDetector from "i18next-browser-languagedetector";
${imports.join("\n")}

i18n
  .use(LanguageDetector)
  .use(initReactI18next)
  .init({
    resources: {
${resources.join("\n")}
    },
    fallbackLng: "${defaultLocale}",
    interpolation: {
      escapeValue: false,
    },
  });

export default i18n;
`;
}

function findReactEntry(projectRoot: string): string | null {
  const candidates = [
    "src/main.tsx",
    "src/main.jsx",
    "src/index.tsx",
    "src/index.jsx",
    "src/main.ts",
    "src/index.ts",
    "src/main.js", // Create React App / Vite with JavaScript
    "src/index.js",
  ];
  for (const name of candidates) {
    const full = resolve(projectRoot, name);
    if (existsSync(full)) return full;
  }
  return null;
}

// --- Main command ---

export async function setupCommand(
  projectRoot: string,
  options: SetupOptions,
): Promise<void> {
  if (options.verbose) {
    logger.setLevel("debug");
  }

  const config = loadConfig(projectRoot);
  const framework = detectFramework(projectRoot);
  const pm = detectPackageManager(projectRoot);

  console.log("");
  console.log(
    `  ${chalk.dim("Detected:")} ${framework === "nextjs" ? "Next.js" : "React"} project using ${pm}`,
  );
  console.log(
    `  ${chalk.dim("Format:")}   ${config.output.format}`,
  );
  console.log(
    `  ${chalk.dim("Locales:")}  ${[config.sourceLocale, ...config.targetLocales].join(", ")}`,
  );
  console.log("");

  // Validate format matches framework
  if (framework === "nextjs" && config.output.format !== "next-intl") {
    logger.warn(
      `Next.js detected but output format is "${config.output.format}". Consider using "next-intl" format.`,
    );
  }
  if (framework === "react" && config.output.format !== "i18next") {
    logger.warn(
      `React detected but output format is "${config.output.format}". Consider using "i18next" format.`,
    );
  }

  let result: { installed: string[]; created: string[]; skipped: string[] };

  const usePrefix = options.seo || config.routing === "prefix";
  if (config.output.format === "next-intl") {
    if (usePrefix) {
      console.log(`  ${chalk.dim("Routing:")}  SEO URL-prefix mode (/es/...)`);
      console.log("");
    }
    result = usePrefix
      ? setupNextIntlPrefix(projectRoot, config, pm, options)
      : setupNextIntl(projectRoot, config, pm, options);
    // Persist the mode: later commands (widget, a plain `setup` re-run) must
    // know the project routes through /es/… — it was never saved (R5b review).
    if (usePrefix && config.routing !== "prefix") persistRouting(projectRoot, "prefix");
  } else {
    result = setupI18next(projectRoot, config, pm, options);
  }

  // Summary
  console.log(chalk.green.bold("  i18n setup complete!"));
  console.log("");

  if (result.installed.length > 0) {
    console.log(`  ${chalk.dim("Installed:")} ${result.installed.join(", ")}`);
  }

  if (result.created.length > 0) {
    console.log(`  ${chalk.dim("Created/Modified:")}`);
    for (const file of result.created) {
      console.log(`    ${chalk.cyan(file)}`);
    }
  }

  if (result.skipped.length > 0) {
    console.log("");
    console.log(`  ${chalk.yellow("Needs a manual step:")}`);
    for (const note of result.skipped) {
      console.log(`    ${chalk.yellow("•")} ${note}`);
    }
  }

  // Only the steps still left (they used to be listed even when done — cycle 4).
  const steps = await pendingNextSteps(projectRoot, config, !!options.seo || config.routing === "prefix");
  console.log("");
  if (steps.length === 0) {
    console.log(chalk.bold("  Translations, t() calls and the switcher are in place — build your app to check it."));
  } else {
    console.log(chalk.bold("  Next steps:"));
    console.log("");
    steps.forEach((s, i) => console.log(`  ${chalk.cyan(`${i + 1}.`)} Run ${chalk.green(s.command)} ${s.why}`));
  }
  console.log("");
}

/**
 * What's left after setup: translate (unless every live string is translated),
 * apply (unless the source already calls t()), widget (unless the switcher
 * exists). Read-only; a catalog that can't be read counts as not translated.
 */
export async function pendingNextSteps(
  projectRoot: string,
  config: TransiaConfig,
  prefix: boolean,
): Promise<Array<{ command: string; why: string }>> {
  const steps: Array<{ command: string; why: string }> = [];
  // Cheap checks only (no extraction: it re-printed parse warnings under the
  // summary and doubled the work when smart mode runs setup — cycle-4 review).
  const appDir = ["src/app", "app"].map((d) => resolve(projectRoot, d)).find((d) => existsSync(d));
  if (prefix && config.output.format === "next-intl" && appDir && routesOutsideLocale(appDir)) {
    steps.push({ command: "transia setup --seo --move", why: "after committing, to move your routes under [locale] (or follow the checklist above)" });
  }
  let translated = false;
  try {
    const catalogs = readCatalogs(resolve(projectRoot, config.output.path), config.output.format, config.targetLocales);
    translated = config.targetLocales.every((l) => Object.keys(catalogs.get(l) ?? {}).length > 0);
  } catch {
    translated = false;
  }
  if (!translated) steps.push({ command: "transia translate", why: "to generate translation files" });
  if (!detectApplied(projectRoot, config.include, config.exclude)) {
    steps.push({ command: "transia apply", why: "to replace hardcoded strings with t() calls" });
  }
  const hasSwitcher = ["src/components", "components"].some((d) =>
    [".tsx", ".jsx"].some((ext) => existsSync(resolve(projectRoot, d, `TransiaLanguageSwitcher${ext}`))),
  );
  if (!hasSwitcher) {
    steps.push({
      command: "transia widget",
      why:
        config.output.format !== "next-intl"
          ? "to add the language switcher"
          : prefix
            ? "to add the language switcher (it switches the /<locale> URL prefix)"
            : "to add the language switcher (it sets the NEXT_LOCALE cookie)",
    });
  }
  return steps;
}
