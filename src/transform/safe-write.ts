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
import { dirname, join, relative, isAbsolute } from "node:path";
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
 * under `.transia-backup/.undone/` so the next undo walks back to the apply
 * before it (re-running used to re-restore the same set and clobber edits made
 * in between). A file whose content no longer matches what that apply wrote has
 * been edited since — it is skipped and reported, never overwritten; its
 * original stays recoverable in the archived set. (Audit BA-7.)
 */
export function undoLatest(projectRoot: string): UndoResult {
  const result: UndoResult = { restored: 0, skipped: [] };
  const backupRoot = join(projectRoot, ".transia-backup");
  if (!existsSync(backupRoot)) return result;

  const sets = readdirSync(backupRoot, { withFileTypes: true })
    .filter((e) => e.isDirectory() && !e.name.startsWith("."))
    .map((e) => e.name)
    .sort(); // ISO-like timestamps sort lexically → last is newest
  if (sets.length === 0) return result;

  const name = sets[sets.length - 1];
  const latest = join(backupRoot, name);
  for (const file of walkFiles(latest)) {
    if (file.endsWith(WRITTEN_SUFFIX)) continue;
    const rel = relative(latest, file);
    const dest = join(projectRoot, rel);
    const marker = file + WRITTEN_SUFFIX;
    if (existsSync(marker) && existsSync(dest)) {
      const written = readFileSync(marker, "utf-8").trim();
      if (sha256(readFileSync(dest, "utf-8")) !== written) {
        result.skipped.push(rel);
        continue;
      }
    }
    mkdirSync(dirname(dest), { recursive: true });
    copyFileSync(file, dest);
    result.restored++;
  }

  const archive = join(backupRoot, UNDONE_DIR);
  mkdirSync(archive, { recursive: true });
  renameSync(latest, join(archive, name));
  return result;
}

/** Unified diff for `--dry-run` output. */
export function unifiedDiff(filename: string, before: string, after: string): string {
  return createPatch(filename, before, after);
}
