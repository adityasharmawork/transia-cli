import {
  existsSync,
  copyFileSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  writeFileSync,
  renameSync,
} from "node:fs";
import { createHash } from "node:crypto";
import { basename, dirname, join, relative, isAbsolute } from "node:path";
import MagicString from "magic-string";
import { createPatch } from "diff";
import { parse } from "@babel/parser";
import writeFileAtomic from "write-file-atomic";

export interface Edit {
  start: number;
  end: number;
  replacement: string;
}

export interface Insertion {
  pos: number;
  text: string;
}

/**
 * Produce the transformed source by applying byte-range edits and insertions
 * surgically via magic-string. Untouched bytes are preserved exactly (no
 * reprint, so comments/whitespace/quotes survive). Overlapping edits are a bug
 * in the caller and throw here rather than splice corrupt output.
 */
export function buildEdit(
  source: string,
  edits: Edit[],
  insertions: Insertion[],
): string {
  const sorted = [...edits].sort((a, b) => a.start - b.start);
  for (let i = 1; i < sorted.length; i++) {
    if (sorted[i].start < sorted[i - 1].end) {
      throw new Error(
        `Overlapping edits: [${sorted[i - 1].start},${sorted[i - 1].end}) and [${sorted[i].start},${sorted[i].end})`,
      );
    }
  }

  const s = new MagicString(source);
  for (const e of edits) {
    s.overwrite(e.start, e.end, e.replacement);
  }
  for (const ins of insertions) {
    s.appendLeft(ins.pos, ins.text);
  }
  return s.toString();
}

/** Does `source` parse strictly (no error recovery)? The bar every write must clear. */
export function reparses(source: string): boolean {
  try {
    parse(source, {
      sourceType: "module",
      plugins: ["jsx", "typescript", "decorators-legacy"],
    });
    return true;
  } catch {
    return false;
  }
}

/**
 * Write a transformed file only if it still parses, backing up the original
 * first so the write is reversible. A transform that would make the file
 * unparseable is never written — the file is left exactly as it was.
 */
export function safeWriteFile(
  absPath: string,
  newSource: string,
  opts: { backupPath: string },
): "written" | "skipped-unparseable" {
  try {
    parse(newSource, {
      sourceType: "module",
      plugins: ["jsx", "typescript", "decorators-legacy"],
      // strict: no errorRecovery — if the transform broke syntax, bail.
    });
  } catch {
    return "skipped-unparseable";
  }

  if (existsSync(absPath)) {
    mkdirSync(dirname(opts.backupPath), { recursive: true });
    copyFileSync(absPath, opts.backupPath);
    // Record what apply wrote, so undo can tell whether the user has edited the
    // file since — and refuse to overwrite those edits (audit BA-7).
    writeFileSync(opts.backupPath + WRITTEN_SUFFIX, sha256(newSource));
  }

  writeFileAtomic.sync(absPath, newSource);
  return "written";
}

/** Sidecar next to each backup holding the sha256 of what apply wrote (BA-7). */
export const WRITTEN_SUFFIX = ".transia-written";
const UNDONE_DIR = ".undone";

function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

/**
 * Where to back up `file` inside `backupDir`, mirroring its path relative to the
 * project — or null for a file outside the project root (an include glob like
 * `../shared/**`), whose backup would escape the set and could land in the
 * project tree (audit BA-7). Callers must skip such files.
 */
export function backupPathFor(projectRoot: string, backupDir: string, file: string): string | null {
  const rel = relative(projectRoot, file);
  if (rel === "" || rel.startsWith("..") || isAbsolute(rel)) return null;
  return join(backupDir, rel);
}

function walkFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walkFiles(full));
    else out.push(full);
  }
  return out;
}

export interface UndoResult {
  /** Files restored to their pre-apply content. */
  restored: number;
  /** Project-relative files left alone because they were edited after the apply. */
  skipped: string[];
}

/**
 * Undo the most recent `apply`: restore its backup set, then archive the set
 * under `.transia-backup/apply/.undone/` so the next undo walks back to the apply
 * before it (re-running used to re-restore the same set and clobber edits made
 * in between). A file whose content no longer matches what that apply wrote has
 * been edited since — it is skipped and reported, never overwritten; its
 * original stays recoverable in the archived set. (Audit BA-7.)
 */
export function undoLatest(projectRoot: string, setDir?: string): UndoResult {
  const result: UndoResult = { restored: 0, skipped: [] };
  // Only `apply` writes here. setup's backups (timestamp sets, next-config/)
  // live elsewhere under .transia-backup/ and are never undone by apply --undo —
  // walking back into them re-installed a 404-causing middleware (R2b review).
  const root = applyBackupRoot(projectRoot);
  let target = setDir;
  if (!target) {
    if (!existsSync(root)) return result;
    const sets = readdirSync(root, { withFileTypes: true })
      .filter((e) => e.isDirectory() && !e.name.startsWith("."))
      .map((e) => e.name)
      .sort(); // ISO-like timestamps sort lexically → last is newest
    if (sets.length === 0) return result;
    target = join(root, sets[sets.length - 1]);
  }
  if (!existsSync(target)) return result;

  for (const file of walkFiles(target)) {
    if (file.endsWith(WRITTEN_SUFFIX)) continue;
    const rel = relative(target, file);
    const dest = join(projectRoot, rel);
    const marker = file + WRITTEN_SUFFIX;
    if (existsSync(marker)) {
      // Deleted or edited since this apply → the user's change wins; skip it.
      if (!existsSync(dest) || sha256(readFileSync(dest, "utf-8")) !== readFileSync(marker, "utf-8").trim()) {
        result.skipped.push(rel);
        continue;
      }
    }
    mkdirSync(dirname(dest), { recursive: true });
    copyFileSync(file, dest);
    result.restored++;
  }

  // Archive so the next undo reaches the apply before this one. A unique name
  // avoids ENOTEMPTY when a set with the same name was archived before.
  const archive = join(root, UNDONE_DIR);
  mkdirSync(archive, { recursive: true });
  let dest = join(archive, basename(target));
  if (existsSync(dest)) dest = `${dest}-${Date.now()}`;
  renameSync(target, dest);
  return result;
}

/** Where `apply` keeps its backup sets (one timestamped directory per run). */
export function applyBackupRoot(projectRoot: string): string {
  return join(projectRoot, ".transia-backup", "apply");
}

/** Unified diff for `--dry-run` output. */
export function unifiedDiff(filename: string, before: string, after: string): string {
  return createPatch(filename, before, after);
}
