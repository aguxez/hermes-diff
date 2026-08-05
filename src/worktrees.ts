// Worktree discovery and per-worktree status. Identity is the pair
// (common git dir, worktree git dir) — never the branch name.
// All discovery reads git through the allowlisted spawn wrapper.

import { existsSync } from 'node:fs';
import { join, basename, isAbsolute } from 'node:path';
import { git, GitError } from './git';
import { sha256Hex, Logger } from './util';

export interface WorktreeEntry {
  path: string;
  head: string | null;
  branch: string | null; // null => detached
  locked: boolean;
  prunable: boolean;
}

export interface WorktreeIdentity {
  id: string; // sha256(commonDir \0 gitDir)
  commonDir: string;
  gitDir: string;
}

export interface WorktreeStatus {
  head: string | null;
  branch: string | null;
  detached: boolean;
  ahead: number;
  behind: number;
  staged: number;
  unstaged: number;
  untracked: number;
  binary: number;
}

// Parse `git worktree list --porcelain -z` output.
export function parseWorktreeList(output: string): WorktreeEntry[] {
  const entries: WorktreeEntry[] = [];
  const records = output.split('\0').filter((r) => r.length > 0);
  for (const rec of records) {
    const lines = rec.split('\n');
    const e: WorktreeEntry = { path: '', head: null, branch: null, locked: false, prunable: false };
    for (const line of lines) {
      if (line.startsWith('worktree ')) e.path = line.slice('worktree '.length).trim();
      else if (line.startsWith('HEAD ')) e.head = line.slice('HEAD '.length).trim();
      else if (line.startsWith('branch refs/heads/')) e.branch = line.slice('branch refs/heads/'.length).trim();
      else if (line === 'detached') e.branch = null;
      else if (line.startsWith('locked')) e.locked = true;
      else if (line.startsWith('prunable')) e.prunable = true;
    }
    if (e.path) entries.push(e);
  }
  return entries;
}

export function makeIdentity(commonDir: string, gitDir: string): WorktreeIdentity {
  return {
    id: sha256Hex(`${commonDir}\0${gitDir}`),
    commonDir,
    gitDir,
  };
}

export interface RepoInfo {
  commonDir: string;
  repoRoot: string; // main worktree path
  valid: boolean;
  error: string | null;
}

// Resolve the repository from any path inside it (any worktree works).
export async function resolveRepo(path: string, logger: Logger): Promise<RepoInfo> {
  try {
    const r = await git(
      ['rev-parse', '--absolute-git-dir', '--git-common-dir', '--show-toplevel'],
      { cwd: path, allowFail: true },
      logger,
    );
    if (r.code !== 0) {
      return { commonDir: '', repoRoot: '', valid: false, error: `Not a git repository: ${path}` };
    }
    const [gitDir, commonDir, toplevel] = r.stdout.trim().split('\n');
    if (!gitDir || !commonDir || !toplevel) {
      return { commonDir: '', repoRoot: '', valid: false, error: `Cannot resolve git dirs for ${path}` };
    }
    return { commonDir, repoRoot: toplevel, valid: true, error: null };
  } catch (e) {
    return { commonDir: '', repoRoot: '', valid: false, error: String(e) };
  }
}

export async function listWorktrees(repoPath: string, logger: Logger): Promise<WorktreeEntry[]> {
  const r = await git(['worktree', 'list', '--porcelain', '-z'], { cwd: repoPath }, logger);
  return parseWorktreeList(r.stdout);
}

export async function resolveIdentity(
  worktreePath: string,
  logger: Logger,
): Promise<WorktreeIdentity | null> {
  try {
    const r = await git(
      ['rev-parse', '--absolute-git-dir', '--git-common-dir'],
      { cwd: worktreePath, allowFail: true },
      logger,
    );
    if (r.code !== 0) return null;
    const [gitDir, commonDir] = r.stdout.trim().split('\n');
    if (!gitDir || !commonDir) return null;
    return makeIdentity(commonDir, gitDir);
  } catch {
    return null;
  }
}

export async function isDetached(worktreePath: string, logger: Logger): Promise<boolean> {
  try {
    const r = await git(
      ['symbolic-ref', '-q', '--short', 'HEAD'],
      { cwd: worktreePath, allowFail: true },
      logger,
    );
    return r.code !== 0 || r.stdout.trim() === '';
  } catch {
    return true;
  }
}

export async function currentBranch(worktreePath: string, logger: Logger): Promise<string | null> {
  try {
    const r = await git(
      ['rev-parse', '--abbrev-ref', 'HEAD'],
      { cwd: worktreePath, allowFail: true },
      logger,
    );
    const b = r.stdout.trim();
    if (r.code !== 0 || b === '' || b === 'HEAD') return null;
    return b;
  } catch {
    return null;
  }
}

export interface StatusScan {
  head: string | null;
  branch: string | null;
  detached: boolean;
  ahead: number;
  behind: number;
  staged: number;
  unstaged: number;
  untracked: number;
  binary: number;
  changedFiles: string[]; // tracked changes (paths, current side)
  renames: { newPath: string; origPath: string; score: number }[];
  untrackedFiles: string[]; // untracked non-directory entries
}

// Full status scan with porcelain v2 (-z). Returns counts plus the changed
// file lists that drive diff computation.
export async function scanStatus(worktreePath: string, logger: Logger): Promise<StatusScan> {
  const r = await git(
    ['status', '--porcelain=v2', '-z', '--branch'],
    { cwd: worktreePath },
    logger,
  );
  return parsePorcelainV2(r.stdout);
}

// Pure parser for `git status --porcelain=v2 -z --branch` output.
// In -z mode, rename records are
// `2 <XY> <sub> <mH> <mI> <mW> <hH> <hI> <Xscore> <path>\0<origPath>` so the
// original path arrives as the FOLLOWING NUL-separated part (lookahead).
export function parsePorcelainV2(out: string): StatusScan {
  const scan: StatusScan = {
    head: null,
    branch: null,
    detached: false,
    ahead: 0,
    behind: 0,
    staged: 0,
    unstaged: 0,
    untracked: 0,
    binary: 0,
    changedFiles: [],
    renames: [],
    untrackedFiles: [],
  };
  const parts = out.split('\0');
  for (let i = 0; i < parts.length; i++) {
    const p = parts[i];
    if (p.startsWith('# ')) {
      const h = p.slice(2);
      if (h.startsWith('branch.oid ')) scan.head = h.slice('branch.oid '.length);
      else if (h.startsWith('branch.head ')) {
        const name = h.slice('branch.head '.length);
        scan.branch = name === '(detached)' ? null : name;
        scan.detached = name === '(detached)';
      } else if (h.startsWith('branch.ab ')) {
        const m = /^branch\.ab \+(\d+) -(\d+)$/.exec(h);
        if (m) {
          scan.ahead = Number(m[1]);
          scan.behind = Number(m[2]);
        }
      }
      continue;
    }
    if (p.startsWith('1 ')) {
      // 1 <XY> <sub> <mH> <mI> <mW> <hH> <hI> <path>
      const fields = p.split(' ');
      const xy = fields[1];
      const hH = fields[6];
      const path = fields.slice(8).join(' ');
      if (hH === '-') scan.binary++;
      if (xy[0] !== '.') scan.staged++;
      if (xy[1] !== '.') scan.unstaged++;
      scan.changedFiles.push(path);
    } else if (p.startsWith('2 ')) {
      // 2 <XY> <sub> <mH> <mI> <mW> <hH> <hI> <Xscore> <path> (origPath follows as next part)
      const fields = p.split(' ');
      const xy = fields[1];
      const hH = fields[6];
      const scoreMatch = /^[RC](\d+)$/.exec(fields[8] ?? '');
      const score = scoreMatch ? Number(scoreMatch[1]) : 0;
      const newPath = fields.slice(9).join(' ');
      const origPath = parts[i + 1] ?? '';
      if (origPath) i++; // consume the origPath part
      if (hH === '-') scan.binary++;
      if (xy[0] !== '.') scan.staged++;
      if (xy[1] !== '.') scan.unstaged++;
      scan.changedFiles.push(newPath);
      if (xy[0] === 'R' || xy[1] === 'R' || xy[0] === 'C' || xy[1] === 'C') {
        scan.renames.push({ newPath, origPath, score });
      }
    } else if (p.startsWith('u ')) {
      // u <XY> <sub> <m1> <m2> <m3> <mW> <h1> <h2> <h3> <path>
      const fields = p.split(' ');
      scan.staged++;
      scan.changedFiles.push(fields.slice(11).join(' '));
    } else if (p.startsWith('? ')) {
      scan.untracked++;
      const path = p.slice(2);
      if (path.length > 0) scan.untrackedFiles.push(path);
    }
  }
  return scan;
}

export interface BaseInfo {
  baseOid: string | null;
  mergeBase: string | null;
  ahead: number;
  behind: number;
}

// Resolve a base ref and the merge base against HEAD of the worktree.
export async function resolveBase(
  worktreePath: string,
  baseRef: string,
  logger: Logger,
): Promise<BaseInfo> {
  const empty: BaseInfo = { baseOid: null, mergeBase: null, ahead: 0, behind: 0 };
  const verify = await git(
    ['rev-parse', '--verify', '--quiet', `${baseRef}^{commit}`],
    { cwd: worktreePath, allowFail: true },
    logger,
  );
  if (verify.code !== 0) return empty;
  const baseOid = verify.stdout.trim();
  if (!baseOid) return empty;
  try {
    const mb = await git(['merge-base', baseOid, 'HEAD'], { cwd: worktreePath }, logger);
    const mergeBase = mb.stdout.trim();
    const ab = await git(
      ['rev-list', '--left-right', '--count', `${baseOid}...HEAD`],
      { cwd: worktreePath },
      logger,
    );
    const [left, right] = ab.stdout.trim().split(/\s+/).map(Number);
    return {
      baseOid,
      mergeBase,
      ahead: Number.isFinite(left) ? left : 0,
      behind: Number.isFinite(right) ? right : 0,
    };
  } catch (e) {
    if (e instanceof GitError) {
      // merge-base may fail when histories are unrelated
      return { ...empty, baseOid };
    }
    throw e;
  }
}

// HEAD short sha for display.
export async function shortHead(worktreePath: string, logger: Logger): Promise<string | null> {
  try {
    const r = await git(['rev-parse', '--short', 'HEAD'], { cwd: worktreePath }, logger);
    return r.stdout.trim() || null;
  } catch {
    return null;
  }
}

export function worktreeExists(path: string): boolean {
  // A worktree root has a .git entry (directory for the main worktree,
  // file for linked worktrees).
  try {
    return isAbsolute(path) && existsSync(path) && existsSync(join(path, '.git'));
  } catch {
    return false;
  }
}
