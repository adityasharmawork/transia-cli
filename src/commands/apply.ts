import { readFileSync, existsSync } from "node:fs";
import { resolve, relative } from "node:path";
import { execFileSync } from "node:child_process";
import { runTypecheck, newDiagnostics, inconclusiveReason, type TscDiagnostic } from "../transform/typecheck.js";
import { glob } from "glob";
import ora from "ora";
import chalk from "chalk";
import { loadConfig, loadState } from "../state/manager.js";
import { generateKey } from "../utils/crypto.js";
import { recordCandidates, type Candidate } from "../parser/candidates.js";
import { isLikelyUserFacing } from "../parser/classify.js";
import { planHooks, planImports, planMetadata, type HookFormat, type ImportSpec } from "../transform/hooks.js";
import {
  applyBackupRoot,
  backupPathFor,
  buildEdit,
  safeWriteFile,
  reparses,
  undoLatest,
  unifiedDiff,
} from "../transform/safe-write.js";
import { logger } from "../utils/logger.js";
import { TransiaError, ExitCode } from "../utils/errors.js";

interface ApplyOptions {
  dryRun?: boolean;
  verbose?: boolean;
  undo?: boolean;
  typecheck?: boolean; // commander --no-typecheck sets this false; default true
}

export interface TransformOptions {
  knownHashes: Set<string>;
  format: HookFormat;
  excludeAttributes?: string[];
  /** Extra copy attributes to translate (config: apply.includeAttributes). */
  includeAttributes?: string[];
  /** config.sourceLocale — must match extraction (i18next plural forms; same hashes). */
  sourceLocale?: string;
}

export interface TransformResult {
  output: string;
  wrapped: number;
  skippedComponents: string[];
}

/** `name: <expr source>` pairs for a candidate's interpolations, one per name. */
function interpolationValueParts(c: Candidate, source: string): string[] {
  const seen = new Set<string>();
  const parts: string[] = [];
  for (const i of c.interpolations ?? []) {
    if (seen.has(i.name)) continue; // one values key per placeholder name
    seen.add(i.name);
    parts.push(`${i.name}: ${source.slice(i.exprStart, i.exprEnd)}`);
  }
  return parts;
}

/** Build the replacement text for a single recorded site. */
/** `\`${lead}${call}${trail}\`` when the value had edge whitespace (kept outside t() — A3-1). */
function withEdges(c: Candidate, call: string): string {
  if (!c.edgeLead && !c.edgeTrail) return call;
  return `\`${c.edgeLead ?? ""}\${${call}}${c.edgeTrail ?? ""}\``;
}

function buildReplacement(c: Candidate, tName: string, source: string): string {
  const key = generateKey(c.sanitized, c.hash);

  if (c.role === "jsx-rich") {
    // t.rich: a render function per inline markup tag, then any interpolation
    // values. The render fn re-uses the ORIGINAL opening tag verbatim (attrs and
    // all) and wraps the translated chunks: `a: (chunks) => <a href="/x">{chunks}</a>`.
    const parts: string[] = [];
    for (const tag of c.richTags ?? []) {
      // `<my-button>` → a quoted key (`{ my-button: … }` is a syntax error — A3-5).
      const prop = /^[A-Za-z_$][\w$]*$/.test(tag.name) ? tag.name : JSON.stringify(tag.name);
      parts.push(
        tag.voidTag
          ? `${prop}: () => ${source.slice(tag.openStart, tag.openEnd)}`
          : `${prop}: (chunks) => ${source.slice(tag.openStart, tag.openEnd)}{chunks}</${tag.elementName}>`,
      );
    }
    parts.push(...interpolationValueParts(c, source));
    return `{${tName}.rich("${key}", { ${parts.join(", ")} })}`;
  }

  if (c.role === "template" || c.role === "jsx-compound" || c.role === "plural") {
    const parts = interpolationValueParts(c, source);
    const callExpr =
      parts.length > 0
        ? `${tName}("${key}", { ${parts.join(", ")} })`
        : `${tName}("${key}")`;
    // A template literal and a plural ternary already sit inside their own `{…}`
    // expression container; a compound run replaces raw JSX children, so it needs
    // wrapping braces.
    return c.role === "jsx-compound" ? `{${callExpr}}` : withEdges(c, callExpr);
  }

  const call = `${tName}("${key}")`;
  // jsx-text and a bare attribute (attr="literal") need a container; an
  // attribute that already used {...} must not get doubled braces.
  if (c.role === "jsx-text") return `{${call}}`;
  const expr = withEdges(c, call);
  if (c.role === "jsx-attr") return c.attrExpressionContainer ? expr : `{${expr}}`;
  return expr;
}

/**
 * The pure core of `apply`: given a file's source and the set of hashes known
 * to be translated, return the transformed source. Replaces ONLY recorded,
 * user-facing, already-translated sites (by exact byte range), inserts a
 * scope-correct hook per component, and leaves everything else byte-for-byte
 * unchanged. Returns the input unchanged when there is nothing safe to do.
 */
export function transformSource(
  source: string,
  filePath: string,
  opts: TransformOptions,
): TransformResult {
  const exclude = opts.excludeAttributes ?? [];
  const include = opts.includeAttributes ?? [];
  // Rich text (t.rich) is next-intl-only; plurals work in both (i18next stores
  // them as key_one/key_other …, see output/i18next-plural.ts).
  const nextIntl = opts.format === "next-intl";
  const candidates = recordCandidates(source, filePath, {
    richText: nextIntl,
    plural: true,
    sourceLocale: opts.sourceLocale,
    icu: nextIntl, // must match the extract side (same hashes)
  });

  let keep = candidates.filter(
    (c) => isLikelyUserFacing(c, exclude, include) && opts.knownHashes.has(c.hash),
  );

  // E2-9: metadata sites aren't in a component — the whole `export const
  // metadata` becomes a `generateMetadata` (planned separately).
  const metaSites = keep.filter((c) => c.role === "metadata" && c.metadata);
  keep = keep.filter((c) => c.role !== "metadata");
  const meta =
    nextIntl && metaSites.length > 0
      ? planMetadata(
          source,
          metaSites[0].metadata!,
          metaSites.map((c) => ({ start: c.start, end: c.end, key: generateKey(c.sanitized, c.hash) })),
        )
      : undefined;
  const metaWrapped = meta && !meta.skipped ? metaSites.length : 0;
  const metaSkipped = meta?.skipped ? [meta.skipped] : [];

  if (keep.length === 0 && metaWrapped === 0) {
    return { output: source, wrapped: 0, skippedComponents: metaSkipped };
  }

  const componentPaths = [
    ...new Set(keep.map((c) => c.componentPath).filter((p) => p !== "")),
  ];
  // First wrapped site per component: an existing hook is reused only if it is
  // declared before it (else t() would hit the binding's TDZ) (R3 review).
  const firstSiteByComponent = new Map<string, number>();
  for (const c of keep) {
    if (c.componentPath === "") continue;
    const prev = firstSiteByComponent.get(c.componentPath);
    if (prev === undefined || c.start < prev) firstSiteByComponent.set(c.componentPath, c.start);
  }
  const sitesByComponent = new Map<string, number[]>();
  for (const c of keep) {
    if (c.componentPath === "") continue;
    sitesByComponent.set(c.componentPath, [...(sitesByComponent.get(c.componentPath) ?? []), c.start]);
  }
  let hookPlan = planHooks(source, componentPaths, opts.format, firstSiteByComponent, sitesByComponent);

  // Drop sites whose component could not be safely wired with a hook. A site
  // with no hook host at all (module-level helper / JSX, class component) is
  // reported too — it used to be dropped silently, though it was translated.
  const hostless = keep.some((c) => c.componentPath === "");
  const inParams = (c: (typeof keep)[number]): boolean => {
    const span = hookPlan.paramSpanByComponent.get(c.componentPath);
    return !!span && c.start >= span[0] && c.end <= span[1];
  };
  const paramSites = keep.some(inParams);
  const keptBeforeHookFilter = keep.length;
  keep = keep.filter(
    (c) =>
      c.componentPath !== "" && !hookPlan.skippedComponents.has(c.componentPath) && !inParams(c),
  );
  // Sites were dropped (parameter defaults, unwireable components): plan again
  // from the KEPT sites only — no unused hook for a component left with none
  // (A3-11), and a dropped site no longer blocks reusing an existing hook.
  const firstPlanSkips = hookPlan.skippedComponents;
  if (keep.length < keptBeforeHookFilter) {
    const wired = [...new Set(keep.map((c) => c.componentPath))];
    const first = new Map<string, number>();
    const sites = new Map<string, number[]>();
    for (const c of keep) {
      const prev = first.get(c.componentPath);
      if (prev === undefined || c.start < prev) first.set(c.componentPath, c.start);
      sites.set(c.componentPath, [...(sites.get(c.componentPath) ?? []), c.start]);
    }
    hookPlan = planHooks(source, wired, opts.format, first, sites);
  }
  const skipped = [
    ...firstPlanSkips.keys(),
    ...(hostless ? ["(outside a component)"] : []),
    ...(paramSites ? ["(parameter default value)"] : []),
    ...metaSkipped,
  ];
  if (keep.length === 0 && metaWrapped === 0) {
    return { output: source, wrapped: 0, skippedComponents: skipped };
  }

  const edits = [
    ...keep.map((c) => ({
      start: c.start,
      end: c.end,
      replacement: buildReplacement(
        c,
        hookPlan.tNameByComponent.get(c.componentPath) ?? "t",
        source,
      ),
    })),
    ...(metaWrapped > 0 ? meta!.edits : []),
  ];

  // One import per module+name, whether a component hook or the metadata needs it.
  const specs: ImportSpec[] = [];
  for (const spec of [
    ...(keep.length > 0 ? hookPlan.importSpecs : []),
    ...(metaWrapped > 0 ? meta!.importSpecs : []),
  ]) {
    if (!specs.some((s) => s.module === spec.module && s.name === spec.name && s.local === spec.local)) specs.push(spec);
  }
  const insertions = [
    ...(keep.length > 0 ? hookPlan.insertions : []),
    ...(metaWrapped > 0 ? meta!.insertions : []),
    ...planImports(source, specs),
  ];

  const output = buildEdit(source, edits, insertions);
  return { output, wrapped: keep.length + metaWrapped, skippedComponents: skipped };
}

export async function applyCommand(
  projectRoot: string,
  options: ApplyOptions,
): Promise<void> {
  if (options.verbose) logger.setLevel("debug");

  if (options.undo) {
    const { restored, skipped } = undoLatest(projectRoot);
    if (restored === 0 && skipped.length === 0) {
      logger.info("No backup found to undo.");
      return;
    }
    if (restored > 0) logger.info(`Restored ${restored} file(s) from the most recent backup.`);
    if (skipped.length > 0) {
      logger.warn(
        `Left ${skipped.length} file(s) alone because they were edited after that apply ` +
          `(their originals are kept in .transia-backup/apply/.undone/): ${skipped.join(", ")}`,
      );
    }
    return;
  }

  // Safety: warn on uncommitted changes (advisory; the real net is backup + validate).
  if (!options.dryRun && existsSync(resolve(projectRoot, ".git"))) {
    try {
      const status = execFileSync("git", ["status", "--porcelain"], {
        cwd: projectRoot,
        stdio: ["pipe", "pipe", "pipe"],
      })
        .toString()
        .trim();
      if (status.length > 0) {
        logger.warn(
          "You have uncommitted changes. 'transia apply' backs up every file it " +
            "rewrites (restore with 'transia apply --undo'), but committing first is " +
            "still recommended.",
        );
      }
    } catch {
      // not a git repo / git unavailable — skip
    }
  }

  const config = loadConfig(projectRoot);
  const state = loadState(projectRoot);
  const knownHashes = new Set(Object.keys(state.strings));
  if (knownHashes.size === 0) {
    throw new TransiaError(
      ExitCode.STATE_ERROR,
      'No translations found. Run "transia translate" first.',
    );
  }
  const excludeAttributes = config.apply?.excludeAttributes ?? [];
  const includeAttributes = config.apply?.includeAttributes ?? [];
  const format = config.output.format as HookFormat;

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
  const uniqueFiles = [...new Set(files)];
  spinner.succeed(`Found ${uniqueFiles.length} source files`);
  if (uniqueFiles.length === 0) {
    logger.warn("No source files found.");
    return;
  }

  const timestamp = new Date().toISOString().replace(/[:.]/g, "-");
  const backupDir = resolve(applyBackupRoot(projectRoot), timestamp);

  // 1) Plan every file's change in memory (transforms are pure).
  const applySpinner = ora("Planning changes to source files...").start();
  const modified: Array<{ file: string; count: number }> = [];
  const skippedFiles: string[] = [];
  const diffs: string[] = [];
  let totalWrapped = 0;
  let skippedComponentCount = 0;
  const plans: Array<{ file: string; relPath: string; source: string; output: string; wrapped: number }> = [];

  for (const file of uniqueFiles) {
    const source = readFileSync(file, "utf-8");
    const relPath = relative(projectRoot, file);

    let result: TransformResult;
    try {
      result = transformSource(source, relPath, {
        knownHashes,
        format,
        excludeAttributes,
        includeAttributes,
        sourceLocale: config.sourceLocale,
      });
    } catch (error) {
      skippedFiles.push(relPath);
      logger.debug(
        `Skipped ${relPath}: ${error instanceof Error ? error.message : String(error)}`,
      );
      continue;
    }

    skippedComponentCount += result.skippedComponents.length;

    if (result.output === source) continue; // nothing to do / idempotent

    // The same bar as a real write, so --dry-run never promises a file the real
    // run would refuse (audit BA-8).
    if (!reparses(result.output)) {
      skippedFiles.push(relPath);
      logger.warn(`Skipped ${relPath}: the transform would not re-parse.`);
      continue;
    }
    if (backupPathFor(projectRoot, backupDir, file) === null) {
      // Outside the project root (e.g. an include glob like ../shared/**): its
      // backup would escape the backup set, so it is never rewritten.
      skippedFiles.push(relPath);
      logger.warn(`Skipped ${relPath}: it is outside the project root, so it can't be backed up safely.`);
      continue;
    }
    plans.push({ file, relPath, source, output: result.output, wrapped: result.wrapped });
  }
  applySpinner.succeed(`Processed ${uniqueFiles.length} files`);

  if (options.dryRun) {
    for (const plan of plans) {
      diffs.push(unifiedDiff(plan.relPath, plan.source, plan.output));
      modified.push({ file: plan.relPath, count: plan.wrapped });
      totalWrapped += plan.wrapped;
    }
  } else {
    // 2) Baseline: the type errors the project ALREADY has. Real repos often have
    //    some; the gate must judge only what apply introduces (audit BA-6).
    const gate = options.typecheck !== false && plans.length > 0;
    let baseline: TscDiagnostic[] | null = null;
    let gateSkipped: string | null = null;
    if (gate) {
      const tcSpinner = ora("Recording existing type errors...").start();
      const run = runTypecheck(projectRoot);
      if (run.status === "skipped") {
        gateSkipped = run.reason;
        tcSpinner.stop();
      } else {
        const why = inconclusiveReason(run.diagnostics);
        if (why) {
          // tsc checks no types at all in this state: "no new errors" would be a lie.
          gateSkipped = `the type check is inconclusive — ${why}`;
          tcSpinner.stop();
        } else {
          baseline = run.diagnostics;
          tcSpinner.succeed(
            baseline.length === 0 ? "Project type-checks cleanly" : `Project has ${baseline.length} existing type error(s)`,
          );
        }
      }
    }

    // 3) Write (backup + strict re-parse per file).
    for (const plan of plans) {
      const backupPath = backupPathFor(projectRoot, backupDir, plan.file);
      if (backupPath === null) {
        // Outside the project root (e.g. an include glob like ../shared/**): its
        // backup would escape the backup set, so we refuse to rewrite it.
        skippedFiles.push(plan.relPath);
        logger.warn(`Skipped ${plan.relPath}: it is outside the project root, so it can't be backed up safely.`);
        continue;
      }
      const outcome = safeWriteFile(plan.file, plan.output, { backupPath });
      if (outcome === "written") {
        modified.push({ file: plan.relPath, count: plan.wrapped });
        totalWrapped += plan.wrapped;
      } else {
        skippedFiles.push(plan.relPath);
        logger.warn(`Skipped ${plan.relPath}: the transform would not re-parse.`);
      }
    }

    // 4) Gate: only errors apply INTRODUCED roll back — and the user sees them (E2-12).
    if (gateSkipped && modified.length > 0) {
      logger.warn(`Skipped the type-check gate: ${gateSkipped}. Your changes are kept — review them with \`git diff\`.`);
    }
    if (baseline && modified.length > 0) {
      const tcSpinner = ora("Type-checking the changes...").start();
      const after = runTypecheck(projectRoot);
      const fresh = after.status === "ok" ? newDiagnostics(baseline, after.diagnostics) : [];
      if (fresh.length === 0) {
        tcSpinner.succeed(
          "Type check passed" +
            (baseline.length > 0 ? ` (${baseline.length} pre-existing error(s) ignored — not caused by apply)` : ""),
        );
      } else {
        tcSpinner.fail(`Type check failed: apply introduced ${fresh.length} error(s)`);
        for (const d of fresh.slice(0, 10)) console.log(chalk.red(`    ${d.text}`));
        if (fresh.length > 10) console.log(chalk.dim(`    … and ${fresh.length - 10} more`));
        // Undo THIS run's own set explicitly (never "the newest" — that could be a
        // different set) and archive it (BA-7 / R2b review).
        const { restored, skipped } = undoLatest(projectRoot, backupDir);
        throw new TransiaError(
          ExitCode.PARSE_ERROR,
          `Type check failed after apply; restored ${restored} file(s) from backup` +
            (skipped.length > 0
              ? ` (left ${skipped.length} changed file(s) as-is: ${skipped.join(", ")})`
              : "") +
            `. First error: ${fresh[0].text}. Re-run with --no-typecheck to skip this gate.`,
        );
      }
    }
  }

  // Summary
  console.log("");
  if (options.dryRun) {
    console.log(chalk.yellow.bold("  Dry run — no files were modified"));
    console.log("");
    for (const d of diffs) console.log(d);
  }

  if (modified.length === 0) {
    console.log(
      chalk.green(
        "  Nothing to apply — source files are already using t() calls (or no translated strings matched).",
      ),
    );
  } else {
    console.log(
      chalk.green.bold(
        `  ${options.dryRun ? "Would apply" : "Applied"} ${totalWrapped} replacements across ${modified.length} files:`,
      ),
    );
    console.log("");
    for (const { file, count } of modified) {
      console.log(`    ${chalk.cyan(file)} — ${count} string(s)`);
    }
    console.log("");
    if (!options.dryRun) {
      console.log(
        chalk.dim(
          "  Originals backed up. Review with `git diff`; undo with `transia apply --undo`.",
        ),
      );
      console.log("");
    }
  }

  if (skippedFiles.length > 0) {
    console.log(
      chalk.yellow(
        `  ${skippedFiles.length} file(s) skipped for safety (unsafe transform or unwireable hook).`,
      ),
    );
    console.log("");
  }

  if (skippedComponentCount > 0) {
    console.log(
      chalk.yellow(
        `  ${skippedComponentCount} component(s) left untouched (could not wire a hook safely — ` +
          `e.g. a parenthesized arrow body). Their strings were not wrapped.`,
      ),
    );
    console.log("");
  }
}
