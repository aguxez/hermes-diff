// Diff model: merge-base tree vs working tree (committed + staged + unstaged
// tracked changes), plus untracked text files as new-file diffs. Produces
// hashed, anchorable snapshots. Read-only: no git writes, no file writes.

import { statSync, readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { git } from './git';
import { sha256Hex, Logger } from './util';
import type { DiffSnapshot, DiffFile, DiffHunk, DiffLine } from './shared';
import { resolveBase } from './worktrees';

export const MAX_FILE_BYTES = 512_000; // per-file diff cap
export const MAX_TOTAL_DIFF_BYTES = 4_000_000;
export const MAX_FILES = 400;
export const MAX_HUNKS_PER_FILE = 2000;
const BINARY_SCAN = 8000;

export interface DiffInput {
  worktreePath: string;
  base: string | null;
}

function looksBinary(bytes: Uint8Array): boolean {
  const n = Math.min(bytes.length, BINARY_SCAN);
  for (let i = 0; i < n; i++) {
    if (bytes[i] === 0) return true;
  }
  return false;
}

function fileSize(path: string): number {
  try {
    return statSync(path).size;
  } catch {
    return 0;
  }
}

// Parse a unified diff body into hunks with per-line old/new numbering.
export function parseUnifiedDiff(text: string): DiffHunk[] {
  const hunks: DiffHunk[] = [];
  const lines = text.split('\n');
  let cur: DiffHunk | null = null;
  let oldLine = 0;
  let newLine = 0;

  const flush = () => {
    if (!cur) return;
    cur.hash = sha256Hex(`${cur.header}\n${cur.lines.map((l) => l.content).join('\n')}`);
    hunks.push(cur);
    cur = null;
  };

  for (const raw of lines) {
    if (raw.length === 0) continue; // trailing empty after final \n
    const m = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(.*)$/.exec(raw);
    if (m) {
      flush();
      cur = {
        header: raw,
        oldStart: Number(m[1]),
        oldLines: m[2] ? Number(m[2]) : 1,
        newStart: Number(m[3]),
        newLines: m[4] ? Number(m[4]) : 1,
        hash: '',
        lines: [],
      };
      oldLine = cur.oldStart;
      newLine = cur.newStart;
      continue;
    }
    if (!cur) continue;
    const c = raw[0];
    if (c === ' ') {
      cur.lines.push({ type: 'ctx', oldLine, newLine, content: raw.slice(1) });
      oldLine++;
      newLine++;
    } else if (c === '+') {
      cur.lines.push({ type: 'add', oldLine: null, newLine, content: raw.slice(1) });
      newLine++;
    } else if (c === '-') {
      cur.lines.push({ type: 'del', oldLine, newLine: null, content: raw.slice(1) });
      oldLine++;
    } else if (c === '\\') {
      // "\ No newline at end of file" — keep as context marker line
      cur.lines.push({ type: 'ctx', oldLine: null, newLine: null, content: raw });
    }
    if (cur.lines.length > MAX_HUNKS_PER_FILE * 2) break; // pathological
  }
  flush();
  return hunks;
}

export interface NameStatusEntry {
  status: string; // A, D, M, R<score>, C<score>
  path: string; // new/current path
  origPath: string | null;
}

// Parse `git diff -z -M --name-status` output.
export function parseNameStatus(output: string): NameStatusEntry[] {
  const parts = output.split('\0').filter((p) => p.length > 0);
  const entries: NameStatusEntry[] = [];
  let i = 0;
  while (i < parts.length) {
    const p = parts[i];
    const status = p;
    if (status.startsWith('R') || status.startsWith('C')) {
      const origPath = parts[i + 1] ?? '';
      const path = parts[i + 2] ?? '';
      entries.push({ status, path, origPath: origPath || null });
      i += 3;
    } else {
      const path = parts[i + 1] ?? '';
      entries.push({ status, path, origPath: null });
      i += 2;
    }
  }
  return entries;
}

const KNOWN_LANGS: Record<string, string> = {
  '.ts': 'typescript', '.tsx': 'tsx', '.js': 'javascript', '.jsx': 'jsx',
  '.mjs': 'javascript', '.cjs': 'javascript', '.json': 'json', '.jsonc': 'json',
  '.md': 'markdown', '.mdx': 'markdown', '.py': 'python', '.rb': 'ruby',
  '.go': 'go', '.rs': 'rust', '.java': 'java', '.c': 'c', '.h': 'c',
  '.cpp': 'cpp', '.hpp': 'cpp', '.cc': 'cpp', '.css': 'css', '.scss': 'scss',
  '.html': 'markup', '.xml': 'markup', '.yml': 'yaml', '.yaml': 'yaml',
  '.sh': 'bash', '.bash': 'bash', '.zsh': 'bash', '.sql': 'sql',
  '.toml': 'toml', '.ini': 'ini', '.php': 'php', '.swift': 'swift',
  '.kt': 'kotlin', '.dart': 'dart', '.vue': 'markup', '.svelte': 'markup',
};

export function langForPath(path: string): string | null {
  const dot = path.lastIndexOf('.');
  if (dot < 0) return null;
  return KNOWN_LANGS[path.slice(dot).toLowerCase()] ?? null;
}

function stripFileHeader(raw: string): string {
  // Remove leading `diff --git ...`, `index ...`, `---`, `+++` lines.
  const lines = raw.split('\n');
  let start = 0;
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i];
    if (l.startsWith('@@')) {
      start = i;
      break;
    }
    if (l.startsWith('diff ') && i > 2) {
      start = i; // safety: skip everything up to first hunk
    }
  }
  return lines.slice(start).join('\n');
}

async function readWorktreeFile(worktreePath: string, rel: string): Promise<Uint8Array | null> {
  // Containment: resolve against the worktree root; reject escapes.
  const full = join(worktreePath, rel);
  const rootResolved = worktreePath.replace(/\/+$/, '');
  if (!full.startsWith(rootResolved + '/') && full !== rootResolved) return null;
  try {
    return readFileSync(full);
  } catch {
    return null;
  }
}

// Merge-base blob for whole-document highlighting; capped like the diff itself.
async function oldSourceFor(
  worktreePath: string,
  mergeBase: string,
  path: string,
  lang: string | null,
  logger: Logger,
): Promise<string | undefined> {
  if (!lang) return undefined;
  // cat-file -p <mergeBase>:<path> — read-only and already allowlisted.
  const r = await git(['cat-file', '-p', `${mergeBase}:${path}`], { cwd: worktreePath, allowFail: true }, logger);
  if (r.code !== 0 || r.stdout.length > MAX_FILE_BYTES) return undefined;
  return r.stdout;
}

export interface ComputedDiff {
  snapshot: DiffSnapshot;
  skippedFiles: number;
}

export async function computeDiff(
  worktreePath: string,
  base: string,
  head: string,
  logger: Logger,
): Promise<ComputedDiff> {
  const baseInfo = await resolveBase(worktreePath, base, logger);
  if (!baseInfo.baseOid || !baseInfo.mergeBase) {
    throw new Error(`Base ref "${base}" does not resolve in this worktree`);
  }

  // Authoritative tracked change list: merge-base tree vs working tree.
  const ns = await git(
    ['diff', '--no-color', '-z', '-M', '--name-status', baseInfo.mergeBase, '--'],
    { cwd: worktreePath },
    logger,
  );
  const tracked = parseNameStatus(ns.stdout);

  // Untracked files (respecting .gitignore).
  const ut = await git(['ls-files', '--others', '--exclude-standard', '-z'], { cwd: worktreePath }, logger);
  const untrackedPaths = ut.stdout.split('\0').filter((p) => p.length > 0);

  const files: DiffFile[] = [];
  let totalBytes = 0;
  let skipped = 0;

  const addFile = (f: DiffFile) => {
    files.push(f);
    totalBytes += Math.min(f.size, MAX_FILE_BYTES);
  };

  const placeholder = (
    path: string,
    oldPath: string | null,
    status: DiffFile['status'],
    reason: 'binary' | 'oversized' | 'unreadable',
    size: number,
  ): DiffFile => ({
    path,
    oldPath,
    status,
    renameScore: null,
    binary: reason === 'binary',
    oversized: reason === 'oversized',
    size,
    lang: langForPath(path),
    fileHash: sha256Hex(`${status}\0${path}\0${reason}`),
    oldLines: 0,
    newLines: 0,
    hunks: [],
  });

  // --- tracked files -----------------------------------------------------
  for (const entry of tracked) {
    if (files.length >= MAX_FILES) {
      skipped++;
      continue;
    }
    const status = entry.status[0];
    const st: DiffFile['status'] =
      status === 'A' ? 'added' : status === 'D' ? 'deleted' : status === 'R' ? 'renamed' : 'modified';
    const renameScore = entry.status.startsWith('R') ? Number(entry.status.slice(1)) : null;
    const abs = join(worktreePath, entry.path);
    const size = status === 'D' ? 0 : fileSize(abs);

    if (status !== 'D' && size > MAX_FILE_BYTES) {
      addFile(placeholder(entry.path, entry.origPath, st, 'oversized', size));
      continue;
    }
    if (status !== 'D') {
      const bytes = await readWorktreeFile(worktreePath, entry.path);
      if (bytes === null) {
        addFile(placeholder(entry.path, entry.origPath, st, 'unreadable', size));
        continue;
      }
      if (looksBinary(bytes)) {
        addFile(placeholder(entry.path, entry.origPath, st, 'binary', size));
        continue;
      }
    }
    if (totalBytes > MAX_TOTAL_DIFF_BYTES) {
      addFile(placeholder(entry.path, entry.origPath, st, 'oversized', size));
      continue;
    }

    const raw = await git(
      ['diff', '--no-color', '-M', '--unified=3', baseInfo.mergeBase, '--', entry.path],
      { cwd: worktreePath },
      logger,
    );
    const hunks = parseUnifiedDiff(stripFileHeader(raw.stdout));
    let oldLines = 0;
    let newLines = 0;
    for (const h of hunks) {
      for (const l of h.lines) {
        if (l.type === 'del' || l.type === 'ctx') oldLines++;
        if (l.type === 'add' || l.type === 'ctx') newLines++;
      }
    }
    const fileHash = sha256Hex(raw.stdout);
    const oldSource = await oldSourceFor(
      worktreePath,
      baseInfo.mergeBase,
      entry.origPath ?? entry.path,
      langForPath(entry.path),
      logger,
    );
    addFile({
      path: entry.path,
      oldPath: entry.origPath,
      status: st,
      renameScore,
      binary: false,
      oversized: false,
      size,
      lang: langForPath(entry.path),
      fileHash,
      oldLines,
      newLines,
      hunks,
      oldSource,
    });
  }

  // --- untracked files ---------------------------------------------------
  for (const rel of untrackedPaths) {
    if (files.length >= MAX_FILES) {
      skipped++;
      continue;
    }
    // Skip directories reported as untracked.
    try {
      const s = statSync(join(worktreePath, rel));
      if (!s.isFile()) continue;
    } catch {
      continue;
    }
    const size = fileSize(join(worktreePath, rel));
    if (size > MAX_FILE_BYTES) {
      addFile(placeholder(rel, null, 'untracked', 'oversized', size));
      continue;
    }
    const bytes = await readWorktreeFile(worktreePath, rel);
    if (bytes === null) {
      addFile(placeholder(rel, null, 'untracked', 'unreadable', 0));
      continue;
    }
    if (looksBinary(bytes)) {
      addFile(placeholder(rel, null, 'untracked', 'binary', size));
      continue;
    }
    if (totalBytes > MAX_TOTAL_DIFF_BYTES) {
      addFile(placeholder(rel, null, 'untracked', 'oversized', size));
      continue;
    }
    const raw = await git(
      ['diff', '--no-color', '--no-index', '--unified=3', '/dev/null', rel],
      { cwd: worktreePath, allowFail: true },
      logger,
    );
    const hunks = parseUnifiedDiff(stripFileHeader(raw.stdout));
    let newLines = 0;
    for (const h of hunks) for (const l of h.lines) if (l.type === 'add' || l.type === 'ctx') newLines++;
    addFile({
      path: rel,
      oldPath: null,
      status: 'untracked',
      renameScore: null,
      binary: false,
      oversized: false,
      size,
      lang: langForPath(rel),
      fileHash: sha256Hex(raw.stdout),
      oldLines: 0,
      newLines,
      hunks,
    });
  }

  const diffHash = sha256Hex(
    files.map((f) => `${f.status}\0${f.oldPath ?? ''}\0${f.path}\0${f.fileHash}`).join('\n'),
  );

  return {
    snapshot: {
      worktreeId: '',
      head,
      base: baseInfo.baseOid,
      mergeBase: baseInfo.mergeBase,
      diffHash,
      computedAt: Date.now(),
      files,
    },
    skippedFiles: skipped,
  };
}

// Resolve a comment selection (single line or range) inside one hunk's lines.
// The range must be on ONE side and inside ONE hunk. Returns the normalized
// start/end indices, the selected line contents, and the normalized end line
// number, or null when the selection is invalid. `endLine === null` means a
// single-line comment anchored at `line`.
export function resolveThreadSelection(
  lines: DiffLine[],
  side: 'old' | 'new',
  line: number,
  endLine: number | null,
): { idxStart: number; idxEnd: number; selected: string[]; end: number } | null {
  const lineAt = (l: DiffLine): number | null => (side === 'old' ? l.oldLine : l.newLine);
  const idxStart = lines.findIndex((l) => lineAt(l) === line);
  if (idxStart < 0) return null;
  if (endLine === null) return { idxStart, idxEnd: idxStart, selected: [lines[idxStart].content], end: line };
  const idxEnd = lines.findIndex((l) => lineAt(l) === endLine);
  if (idxEnd < 0) return null;
  const lo = Math.min(idxStart, idxEnd);
  const hi = Math.max(idxStart, idxEnd);
  const selected = lines.slice(lo, hi + 1).map((l) => l.content);
  const end = lineAt(lines[hi])!;
  return { idxStart: lo, idxEnd: hi, selected, end };
}

// Deterministic quick status hash used to detect "files changed during
// calculation" without re-running the full diff.
export async function statusFingerprint(worktreePath: string, logger: Logger): Promise<string> {
  const r = await git(
    ['status', '--porcelain=v2', '-z'],
    { cwd: worktreePath },
    logger,
  );
  return sha256Hex(r.stdout);
}
