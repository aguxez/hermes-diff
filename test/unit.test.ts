// Unit-level verification for hermes-review core logic.
// Runs with `bun run test` (bun:test). No Hermes gateway required.

import { describe, expect, test, beforeAll, afterAll } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { parseWorktreeList, resolveBase, parsePorcelainV2 } from '../src/worktrees';
import { parseUnifiedDiff, parseNameStatus, computeDiff, resolveThreadSelection } from '../src/diff';
import { rangeSelection } from '../client/diff-utils';
import { sessionWorkspaceMatches } from '../src/hermes/contract';
import { findMarkerInMessages, findHermesReplyAfter } from '../src/flows';
import { validBaseRef } from '../src/security';
import { openDb, Store } from '../src/db';
import { fileViewState, applyFileViews } from '../src/views';
import { WorktreeCoordinator, shouldIgnoreWatchPath, statusSignature } from '../src/coordinator';
import { Logger } from '../src/util';
import { git } from '../src/git';
import type { ReviewThread, DiffLine } from '../src/shared';
import type { StatusScan } from '../src/worktrees';
import {
  parseReviewRoute,
  reviewSearch,
  activeReviewFile,
  captureReviewScroll,
  restoreReviewScroll,
} from '../client/review-navigation';

const logger = new Logger(false);

describe('review navigation', () => {
  test('parses and updates the review route without losing other query parameters', () => {
    expect(parseReviewRoute('?tab=reviews&review=wt-1&file=src%2Fa.ts')).toEqual({
      worktreeId: 'wt-1',
      filePath: 'src/a.ts',
    });
    expect(reviewSearch('?tab=reviews', 'wt-1', 'src/a.ts')).toBe('?tab=reviews&review=wt-1&file=src%2Fa.ts');
    expect(reviewSearch('?tab=reviews&review=wt-1&file=old.ts', 'wt-1', null)).toBe('?tab=reviews&review=wt-1');
  });

  test('tracks the visible file and restores its position after a refresh', () => {
    expect(activeReviewFile([
      { path: 'a.ts', top: -120 },
      { path: 'b.ts', top: 20 },
      { path: 'c.ts', top: 600 },
    ], 45)).toBe('b.ts');

    const saved = captureReviewScroll('a.ts', 980, 1200);
    expect(saved).toEqual({ filePath: 'a.ts', offset: 220 });
    expect(restoreReviewScroll(saved, 1040)).toBe(1260);
  });
});

describe('watcher and status refresh filters', () => {
  test('ignores repository trees that cannot affect the review diff', () => {
    expect(shouldIgnoreWatchPath('.git/index')).toBe(true);
    expect(shouldIgnoreWatchPath('node_modules/package/index.js')).toBe(true);
    expect(shouldIgnoreWatchPath('src/.venv/lib/site.py')).toBe(true);
    expect(shouldIgnoreWatchPath('dist/chunk.js')).toBe(true);
    expect(shouldIgnoreWatchPath('src/app.ts')).toBe(false);
    expect(shouldIgnoreWatchPath(null)).toBe(false);
  });

  test('changes the status signature only when status data changes', () => {
    const base: StatusScan = {
      head: 'abc',
      branch: 'main',
      detached: false,
      ahead: 0,
      behind: 0,
      staged: 0,
      unstaged: 1,
      untracked: 0,
      binary: 0,
      changedFiles: ['src/app.ts'],
      renames: [],
      untrackedFiles: [],
    };
    expect(statusSignature(base)).toBe(statusSignature({ ...base }));
    expect(statusSignature(base)).not.toBe(statusSignature({ ...base, unstaged: 0 }));
  });
});

describe('worktree list parsing', () => {
  test('parses main + linked + detached + locked', () => {
    // Real porcelain format: newline-separated fields per record, NUL between
    // records (with an empty string before the next record).
    const out = [
      'worktree /a/main\nHEAD 496f65599581dadbd0bdce9d944c794386cda4fd\nbranch refs/heads/main',
      '',
      'worktree /a/wt1\nHEAD 526d924cb9e03688a16b43d2439f3ee5b8a75cac\nbranch refs/heads/review/add-base',
      '',
      'worktree /a/wt2\nHEAD 2f8f36fb7932cb4eb5ef8b113550ad51753d9562\ndetached\nlocked by tester\nprunable gitdir file points to non-existent location',
      '',
    ].join('\0');
    const entries = parseWorktreeList(out);
    expect(entries).toHaveLength(3);
    expect(entries[0].path).toBe('/a/main');
    expect(entries[0].branch).toBe('main');
    expect(entries[1].branch).toBe('review/add-base');
    expect(entries[2].branch).toBeNull(); // detached
    expect(entries[2].locked).toBe(true);
    expect(entries[2].prunable).toBe(true);
    expect(entries[2].head).toBe('2f8f36fb7932cb4eb5ef8b113550ad51753d9562');
  });
});

describe('porcelain v2 status parsing', () => {
  test('counts staged/unstaged/untracked/binary and parses rename lookahead', () => {
    const out = [
      '# branch.oid 496f65599581dadbd0bdce9d944c794386cda4fd',
      '# branch.head main',
      '# branch.ab +2 -1',
      '',
      '1 A. N... 000000 100644 100644 0000000000000000000000000000000000000000 b43761b27df02a0c6c305120d37445368d1ac5e1 assets.bin',
      '1 .M N... 100644 100644 100644 e98165edbaf69a8f7a543a9017b2faf6c2e54826 e98165edbaf69a8f7a543a9017b2faf6c2e54826 src/app.ts',
      '2 R. N... 100644 100644 100644 ab6952ace6306dd7ad861a9ddd0b28906625c630 03d97f8b01457ec8202ba667980eca6717b54d95 R86 src/helpers.ts',
      'src/util.ts',
      '? NOTE-untracked.txt',
      '? src/newfile.ts',
      '',
    ].join('\0');
    const scan = parsePorcelainV2(out);
    expect(scan.head).toBe('496f65599581dadbd0bdce9d944c794386cda4fd');
    expect(scan.branch).toBe('main');
    expect(scan.detached).toBe(false);
    expect(scan.ahead).toBe(2);
    expect(scan.behind).toBe(1);
    expect(scan.staged).toBe(2); // assets.bin + rename
    expect(scan.unstaged).toBe(1); // app.ts
    expect(scan.untracked).toBe(2);
    expect(scan.changedFiles).toEqual(['assets.bin', 'src/app.ts', 'src/helpers.ts']);
    expect(scan.renames).toEqual([{ newPath: 'src/helpers.ts', origPath: 'src/util.ts', score: 86 }]);
    expect(scan.untrackedFiles).toEqual(['NOTE-untracked.txt', 'src/newfile.ts']);
  });

  test('detached header', () => {
    const scan = parsePorcelainV2('# branch.oid abc\0# branch.head (detached)\0');
    expect(scan.detached).toBe(true);
    expect(scan.branch).toBeNull();
  });

  test('unmerged entry', () => {
    const out = 'u UU N... 100644 100644 100644 100644 aaaa bbbb cccc dddd file-x\0';
    const scan = parsePorcelainV2(out);
    expect(scan.staged).toBe(1);
    expect(scan.changedFiles).toEqual(['file-x']);
  });
});

describe('unified diff parsing', () => {
  test('parses hunks with old/new line numbers and hashes them', () => {
    const diff = [
      '@@ -5,3 +5,4 @@ export function greet(name: string): string {',
      ' export function add(a: number, b: number): number {',
      '   return a + b;',
      ' }',
      '+// unstaged change',
      '@@ -1,1 +1,1 @@',
      '-old',
      '+new',
    ].join('\n');
    const hunks = parseUnifiedDiff(diff);
    expect(hunks).toHaveLength(2);
    const [h1, h2] = hunks;
    expect(h1.oldStart).toBe(5);
    expect(h1.newStart).toBe(5);
    expect(h1.lines[0].type).toBe('ctx');
    expect(h1.lines[0].oldLine).toBe(5);
    expect(h1.lines[0].newLine).toBe(5);
    expect(h1.lines[3].type).toBe('add');
    expect(h1.lines[3].newLine).toBe(8);
    expect(h1.lines[3].oldLine).toBeNull();
    expect(h2.lines[0].type).toBe('del');
    expect(h2.lines[0].oldLine).toBe(1);
    expect(h2.lines[1].type).toBe('add');
    expect(h2.lines[1].newLine).toBe(1);
    expect(h1.hash).toHaveLength(64);
    expect(h1.hash).not.toBe(h2.hash);
  });
});

describe('name-status parsing', () => {
  test('parses add/modify/rename records from -z output', () => {
    const out = 'A\0new.txt\0M\0mod.txt\0R086\0old.txt\0new2.txt\0D\0gone.txt\0';
    const entries = parseNameStatus(out);
    expect(entries).toEqual([
      { status: 'A', path: 'new.txt', origPath: null },
      { status: 'M', path: 'mod.txt', origPath: null },
      { status: 'R086', path: 'new2.txt', origPath: 'old.txt' },
      { status: 'D', path: 'gone.txt', origPath: null },
    ]);
  });
});

describe('workspace matching', () => {
  test('matches identical and nested paths', () => {
    expect(sessionWorkspaceMatches('/a/b', '/a/b')).toBe(true);
    expect(sessionWorkspaceMatches('/a/b', '/a/b/sub')).toBe(true);
    expect(sessionWorkspaceMatches('/a/b', '/a/c')).toBe(false);
    expect(sessionWorkspaceMatches(null, '/a/b')).toBe(false);
  });
});

describe('marker reconciliation', () => {
  const marker = 'local-review-question:abc-123';
  const messages = [
    { role: 'user', content: 'hello' },
    { role: 'user', content: `payload with ${marker} inside` },
    { role: 'assistant', content: 'here is the answer' },
    { role: 'user', content: 'next question' },
  ];
  test('finds the marker', () => {
    const hit = findMarkerInMessages(messages, marker);
    expect(hit?.index).toBe(1);
    expect(findMarkerInMessages([{ role: 'user', content: 'nothing' }], marker)).toBeNull();
  });
  test('finds the reply after the marker and stops at the next user message', () => {
    expect(findHermesReplyAfter(messages, 1)).toBe('here is the answer');
    expect(findHermesReplyAfter(messages, 3)).toBeNull();
  });
});

describe('base ref validation', () => {
  test('accepts refs and rejects traversal', () => {
    expect(validBaseRef('main')).toBe(true);
    expect(validBaseRef('feature/x-1.2')).toBe(true);
    expect(validBaseRef('v1.2.3')).toBe(true);
    expect(validBaseRef('..')).toBe(false);
    expect(validBaseRef('../etc/passwd')).toBe(false);
    expect(validBaseRef('/abs/path')).toBe(false);
    expect(validBaseRef('a/../b')).toBe(false);
    expect(validBaseRef('')).toBe(false);
    expect(validBaseRef('bad ref with space')).toBe(false);
  });
});

// ---- real repository integration ---------------------------------------------
// Fixture setup uses raw Bun.spawn (NOT the app's read-only git wrapper):
// creating the fixture repo is test setup, and the allowlist must stay strict.
async function fixtureGit(args: string[], cwd: string): Promise<void> {
  const proc = Bun.spawn(['git', ...args], { cwd, stdout: 'pipe', stderr: 'pipe' });
  const code = await proc.exited;
  if (code !== 0) {
    const err = await new Response(proc.stderr).text();
    throw new Error(`fixture git ${args[0]} failed (${code}): ${err}`);
  }
}

describe('diff computation on a real repository', () => {
  let dir: string;
  let wt: string;
  let store: Store;

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'hr-test-'));
    wt = join(dir, 'repo');
    mkdirSync(join(wt, 'src'), { recursive: true });
    await fixtureGit(['init', '-q', '-b', 'main'], wt);
    await fixtureGit(['config', 'user.email', 't@test.dev'], wt);
    await fixtureGit(['config', 'user.name', 'Tester'], wt);
    writeFileSync(join(wt, 'src', 'a.ts'), 'export const A = 1;\n');
    writeFileSync(join(wt, 'README.md'), '# hi\n');
    await fixtureGit(['add', '-A'], wt);
    await fixtureGit(['commit', '-qm', 'init'], wt);
    // working-tree changes: staged, unstaged, untracked text, untracked binary
    writeFileSync(join(wt, 'src', 'a.ts'), 'export const A = 1;\nexport const B = 2;\n');
    await fixtureGit(['add', 'src/a.ts'], wt);
    writeFileSync(join(wt, 'src', 'b.ts'), 'export const C = 3;\n');
    writeFileSync(join(wt, 'data.bin'), Buffer.from([0, 1, 2, 255]));
    writeFileSync(join(wt, 'README.md'), '# hi\n\nmore\n');
    store = new Store(openDb(join(dir, 'review.db')));
  });

  afterAll(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  test('computeDiff renders staged+unstaged+untracked with placeholders and hashes', async () => {
    const head = (await git(['rev-parse', 'HEAD'], { cwd: wt }, logger)).stdout.trim();
    const { snapshot } = await computeDiff(wt, 'main', head, logger);
    expect(snapshot.mergeBase).toBe(head);
    expect(snapshot.diffHash).toHaveLength(64);
    const paths = new Map(snapshot.files.map((f) => [f.path, f]));
    expect(paths.has('src/a.ts')).toBe(true); // staged + unstaged tracked
    expect(paths.has('src/b.ts')).toBe(true); // untracked text
    expect(paths.has('README.md')).toBe(true); // unstaged tracked
    const bin = paths.get('data.bin')!;
    expect(bin.binary).toBe(true);
    expect(bin.hunks).toHaveLength(0);
    // oldSource: merge-base content for whole-document highlighting;
    // untracked files have no base version.
    expect(paths.get('README.md')!.oldSource).toBe('# hi\n');
    expect(paths.get('src/b.ts')!.oldSource).toBeUndefined();
    for (const f of snapshot.files) {
      expect(f.fileHash).toHaveLength(64);
      for (const h of f.hunks) expect(h.hash).toHaveLength(64);
    }
  });

  test('base resolution and ahead/behind', async () => {
    const bi = await resolveBase(wt, 'main', logger);
    expect(bi.baseOid).not.toBeNull();
    expect(bi.mergeBase).not.toBeNull();
    expect(bi.ahead).toBe(0);
    expect(bi.behind).toBe(0);
  });

  test('anchor preservation: unrelated hunk change keeps thread, hunk change flags needs review', async () => {
    const head = (await git(['rev-parse', 'HEAD'], { cwd: wt }, logger)).stdout.trim();
    const { snapshot } = await computeDiff(wt, 'main', head, logger);
    const file = snapshot.files.find((f) => f.path === 'src/a.ts')!;
    const hunk = file.hunks[0];
    const idx = hunk.lines.findIndex((l) => l.type === 'add');
    const anchorLine = hunk.lines[idx];

    const repoId = store.upsertRepo(join(wt, '.git'), wt);
    store.upsertWorktree({
      id: 'wt-test',
      repo_id: repoId,
      git_dir: join(wt, '.git'),
      current_path: wt,
      branch: 'main',
      detached_commit: head,
      base_ref: 'main',
      linked_session_id: null,
      session_title: null,
      link_verified: 0,
      link_mode: 'api',
      path_confirmed: 1,
    });

    const thread: ReviewThread = {
      id: 'thread-1',
      worktreeId: 'wt-test',
      filePath: 'src/a.ts',
      anchorFilePath: 'src/a.ts',
      side: 'new',
      originalLine: anchorLine.newLine!,
      currentLine: anchorLine.newLine!,
      endLine: null,
      hunkHeader: hunk.header,
      hunkHash: hunk.hash,
      contextBefore: hunk.lines.slice(Math.max(0, idx - 2), idx).map((l) => l.content),
      contextAfter: hunk.lines.slice(idx + 1, idx + 3).map((l) => l.content),
      selectedLines: [anchorLine.content],
      diffHash: snapshot.diffHash,
      fileHash: file.fileHash,
      state: 'draft',
      needsReview: false,
      resolved: false,
      anchorNote: null,
      createdAt: 0,
      updatedAt: 0,
      messages: [],
      opId: null,
    };
    store.insertThread(thread);

    const coordinator = new WorktreeCoordinator('wt-test', wt, {
      store,
      logger,
      onEvent: { state: () => undefined, diff: () => undefined },
    });

    // unrelated change (README) -> thread preserved
    writeFileSync(join(wt, 'README.md'), '# hi\n\nmore\n\neven more\n');
    const head2 = (await git(['rev-parse', 'HEAD'], { cwd: wt }, logger)).stdout.trim();
    const snap2 = (await computeDiff(wt, 'main', head2, logger)).snapshot;
    coordinator.reAnchorThread(store.getThread('thread-1')!, snap2);
    const afterUnrelated = store.getThread('thread-1')!;
    expect(afterUnrelated.needsReview).toBe(false);
    expect(afterUnrelated.anchorNote).toBeNull();

    // anchored hunk changed -> needs review
    writeFileSync(join(wt, 'src', 'a.ts'), 'export const A = 1;\nexport const B = 2;\nexport const D = 4;\n');
    const head3 = (await git(['rev-parse', 'HEAD'], { cwd: wt }, logger)).stdout.trim();
    const snap3 = (await computeDiff(wt, 'main', head3, logger)).snapshot;
    coordinator.reAnchorThread(store.getThread('thread-1')!, snap3);
    const afterChange = store.getThread('thread-1')!;
    expect(afterChange.needsReview).toBe(true);
    expect(afterChange.anchorNote).toBe('Hunk changed or removed');
  });
});

describe('multi-line comment selections', () => {
  // ctx 1 / del 2 / add 2 / add 3 / ctx 3(old)-4(new)
  const lines: DiffLine[] = [
    { type: 'ctx', oldLine: 1, newLine: 1, content: 'a' },
    { type: 'del', oldLine: 2, newLine: null, content: 'b' },
    { type: 'add', oldLine: null, newLine: 2, content: 'c' },
    { type: 'add', oldLine: null, newLine: 3, content: 'd' },
    { type: 'ctx', oldLine: 3, newLine: 4, content: 'e' },
  ];

  test('resolveThreadSelection: single line', () => {
    const r = resolveThreadSelection(lines, 'new', 2, null);
    expect(r).toEqual({ idxStart: 2, idxEnd: 2, selected: ['c'], end: 2 });
  });

  test('resolveThreadSelection: range within one side', () => {
    const r = resolveThreadSelection(lines, 'new', 2, 3)!;
    expect(r.idxStart).toBe(2);
    expect(r.idxEnd).toBe(3);
    expect(r.selected).toEqual(['c', 'd']);
    expect(r.end).toBe(3);
  });

  test('resolveThreadSelection: reversed endpoints normalize', () => {
    const r = resolveThreadSelection(lines, 'new', 3, 2)!;
    expect(r.idxStart).toBe(2);
    expect(r.idxEnd).toBe(3);
    expect(r.end).toBe(3);
  });

  test('resolveThreadSelection: old-side range captures the hunk slice', () => {
    const r = resolveThreadSelection(lines, 'old', 2, 3)!;
    // Indices 1..4: the del line, the two intermediate adds, and the ctx line
    // (exact hunk sequence is what anchoring needs).
    expect(r.selected).toEqual(['b', 'c', 'd', 'e']);
    expect(r.end).toBe(3);
  });

  test('resolveThreadSelection: end line on the other side rejected', () => {
    // new-side end 2 exists, but as an old-side comment old line 2 is a del:
    // an endLine that exists only on the other side must fail.
    expect(resolveThreadSelection(lines, 'old', 2, 4)).toBeNull();
    expect(resolveThreadSelection(lines, 'new', 99, null)).toBeNull();
  });

  test('rangeSelection: new-side range over added lines', () => {
    const hunks = [
      {
        content: '@@ -1,3 +1,4 @@',
        oldStart: 1,
        oldLines: 3,
        newStart: 1,
        newLines: 4,
        changes: [
          { type: 'normal', content: 'a', oldLineNumber: 1, newLineNumber: 1 },
          { type: 'delete', content: 'b', lineNumber: 2 },
          { type: 'insert', content: 'c', lineNumber: 2 },
          { type: 'insert', content: 'd', lineNumber: 3 },
          { type: 'normal', content: 'e', oldLineNumber: 3, newLineNumber: 4 },
        ],
      },
    ] as const;
    const insC = hunks[0].changes[2];
    const insD = hunks[0].changes[3];
    const r = rangeSelection(hunks as never, insC as never, insD as never)!;
    expect(r.anchor.line).toBe(2);
    expect(r.anchor.endLine).toBe(3);
    expect(r.anchor.side).toBe('new');
    expect([...r.keys].sort()).toEqual(['I2', 'I3']);
  });

  test('rangeSelection: clamps onto the start side (never spans +/-)', () => {
    const hunks = [
      {
        content: '@@ -1,3 +1,4 @@',
        oldStart: 1,
        oldLines: 3,
        newStart: 1,
        newLines: 4,
        changes: [
          { type: 'normal', content: 'a', oldLineNumber: 1, newLineNumber: 1 },
          { type: 'delete', content: 'b', lineNumber: 2 },
          { type: 'insert', content: 'c', lineNumber: 2 },
          { type: 'insert', content: 'd', lineNumber: 3 },
          { type: 'normal', content: 'e', oldLineNumber: 3, newLineNumber: 4 },
        ],
      },
    ] as const;
    const delB = hunks[0].changes[1];
    const insC = hunks[0].changes[2];
    // start on an insert, drag onto the delete: clamps back to the insert
    const r = rangeSelection(hunks as never, insC as never, delB as never)!;
    expect(r.anchor.line).toBe(2);
    expect(r.anchor.endLine).toBeNull();
    expect([...r.keys]).toEqual(['I2']);
    // start on a delete, extend down over context: old-side range
    const ctxE = hunks[0].changes[4];
    const r2 = rangeSelection(hunks as never, delB as never, ctxE as never)!;
    expect(r2.anchor.side).toBe('old');
    expect(r2.anchor.line).toBe(2);
    expect(r2.anchor.endLine).toBe(3);
    expect([...r2.keys].sort()).toEqual(['D2', 'N3']);
  });

  test('rangeSelection: endpoints in different hunks rejected', () => {
    const h1 = { content: '@@ -1,1 +1,1 @@', oldStart: 1, oldLines: 1, newStart: 1, newLines: 1, changes: [{ type: 'insert', content: 'x', lineNumber: 1 }] };
    const h2 = { content: '@@ -5,1 +5,1 @@', oldStart: 5, oldLines: 1, newStart: 5, newLines: 1, changes: [{ type: 'insert', content: 'y', lineNumber: 5 }] };
    expect(rangeSelection([h1, h2] as never, h1.changes[0] as never, h2.changes[0] as never)).toBeNull();
  });
});

describe('multi-line thread persistence and re-anchoring', () => {
  let dir: string;
  let wt: string;
  let store: Store;

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'prd-ml-'));
    wt = join(dir, 'wt');
    mkdirSync(wt, { recursive: true });
    await fixtureGit(['init', '-q', '-b', 'main'], wt);
    await fixtureGit(['config', 'user.email', 't@t'], wt);
    await fixtureGit(['config', 'user.name', 't'], wt);
    mkdirSync(join(wt, 'src'), { recursive: true });
    writeFileSync(join(wt, 'src', 'a.ts'), 'export const A = 1;\nexport const B = 2;\n');
    await fixtureGit(['add', '-A'], wt);
    await fixtureGit(['commit', '-qm', 'init'], wt);
    writeFileSync(join(wt, 'src', 'a.ts'), 'export const A = 1;\nexport const B = 2;\nexport const C = 3;\nexport const D = 4;\n');
    store = new Store(openDb(join(dir, 'review.db')));
  });

  afterAll(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  test('endLine round-trips through the store and survives reAnchor', async () => {
    const head = (await git(['rev-parse', 'HEAD'], { cwd: wt }, logger)).stdout.trim();
    const { snapshot } = await computeDiff(wt, 'main', head, logger);
    const file = snapshot.files.find((f) => f.path === 'src/a.ts')!;
    const hunk = file.hunks[0];
    const adds = hunk.lines.filter((l) => l.type === 'add');
    expect(adds.length).toBeGreaterThanOrEqual(2);
    const [l1, l2] = adds;

    const repoId = store.upsertRepo(join(wt, '.git'), wt);
    store.upsertWorktree({
      id: 'wt-ml',
      repo_id: repoId,
      git_dir: join(wt, '.git'),
      current_path: wt,
      branch: 'main',
      detached_commit: head,
      base_ref: 'main',
      linked_session_id: null,
      session_title: null,
      link_verified: 0,
      link_mode: 'api',
      path_confirmed: 1,
    });

    const thread: ReviewThread = {
      id: 'thread-range-1',
      worktreeId: 'wt-ml',
      filePath: 'src/a.ts',
      anchorFilePath: 'src/a.ts',
      side: 'new',
      originalLine: l1.newLine!,
      currentLine: l1.newLine!,
      endLine: l2.newLine!,
      hunkHeader: hunk.header,
      hunkHash: hunk.hash,
      contextBefore: hunk.lines.slice(Math.max(0, hunk.lines.indexOf(l1) - 2), hunk.lines.indexOf(l1)).map((l) => l.content),
      contextAfter: hunk.lines.slice(hunk.lines.indexOf(l2) + 1, hunk.lines.indexOf(l2) + 3).map((l) => l.content),
      selectedLines: [l1.content, l2.content],
      diffHash: snapshot.diffHash,
      fileHash: file.fileHash,
      state: 'draft',
      needsReview: false,
      resolved: false,
      anchorNote: null,
      createdAt: 0,
      updatedAt: 0,
      messages: [],
      opId: null,
    };
    store.insertThread(thread);

    const got = store.getThread('thread-range-1')!;
    expect(got.endLine).toBe(l2.newLine!);
    expect(got.selectedLines).toEqual([l1.content, l2.content]);

    // Re-anchor against the identical diff: the range keeps both endpoints.
    const coordinator = new WorktreeCoordinator('wt-ml', wt, {
      store,
      logger,
      onEvent: { state: () => undefined, diff: () => undefined },
    });
    coordinator.reAnchorThread(got, snapshot);
    const after = store.getThread('thread-range-1')!;
    expect(after.needsReview).toBe(false);
    expect(after.currentLine).toBe(l1.newLine!);
    expect(after.endLine).toBe(l2.newLine!);
  });
});

describe('file view progress', () => {
  let dir: string;
  let wt: string;
  let store: Store;

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'hr-view-'));
    wt = join(dir, 'wt');
    mkdirSync(join(wt, 'src'), { recursive: true });
    await fixtureGit(['init', '-q', '-b', 'main'], wt);
    await fixtureGit(['config', 'user.email', 't@t'], wt);
    await fixtureGit(['config', 'user.name', 't'], wt);
    writeFileSync(join(wt, 'src', 'a.ts'), 'export const A = 1;\n');
    await fixtureGit(['add', '-A'], wt);
    await fixtureGit(['commit', '-qm', 'init'], wt);
    writeFileSync(join(wt, 'src', 'a.ts'), 'export const A = 1;\nexport const B = 2;\n');
    store = new Store(openDb(join(dir, 'review.db')));
    const repoId = store.upsertRepo(join(wt, '.git'), wt);
    store.upsertWorktree({
      id: 'wt-view',
      repo_id: repoId,
      git_dir: join(wt, '.git'),
      current_path: wt,
      branch: 'main',
      detached_commit: null,
      base_ref: 'main',
      linked_session_id: null,
      session_title: null,
      link_verified: 0,
      link_mode: 'api',
      path_confirmed: 1,
    });
  });

  afterAll(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  test('fileViewState: viewed only while the diff hash is unchanged', () => {
    expect(fileViewState('h1', 'h1')).toEqual({ viewed: true, updatedSinceViewed: false });
    expect(fileViewState('h1', 'h2')).toEqual({ viewed: false, updatedSinceViewed: true });
    expect(fileViewState(undefined, 'h1')).toEqual({ viewed: false, updatedSinceViewed: false });
  });

  test('new updates reopen a viewed file; unmarking restores unviewed', async () => {
    const head = (await git(['rev-parse', 'HEAD'], { cwd: wt }, logger)).stdout.trim();
    const { snapshot } = await computeDiff(wt, 'main', head, logger);
    const file = snapshot.files.find((f) => f.path === 'src/a.ts')!;

    // mark viewed at the current hash
    const views = store.getFileViews('wt-view');
    views.set('src/a.ts', file.fileHash);
    store.setFileViews('wt-view', views);

    let files = applyFileViews(
      snapshot.files.map((f) => ({ ...f })),
      store.getFileViews('wt-view'),
    );
    const seen = files.find((f) => f.path === 'src/a.ts')!;
    expect(seen.viewed).toBe(true);
    expect(seen.updatedSinceViewed).toBe(false);

    // new updates: the file's diff hash changes and it reopens
    writeFileSync(join(wt, 'src', 'a.ts'), 'export const A = 1;\nexport const B = 2;\nexport const C = 3;\n');
    const { snapshot: snap2 } = await computeDiff(wt, 'main', head, logger);
    files = applyFileViews(
      snap2.files.map((f) => ({ ...f })),
      store.getFileViews('wt-view'),
    );
    const reopened = files.find((f) => f.path === 'src/a.ts')!;
    expect(reopened.viewed).toBe(false);
    expect(reopened.updatedSinceViewed).toBe(true);
    expect(reopened.fileHash).not.toBe(file.fileHash);

    // unmark: the stored hash is dropped entirely
    const v2 = store.getFileViews('wt-view');
    v2.delete('src/a.ts');
    store.setFileViews('wt-view', v2);
    files = applyFileViews(
      snap2.files.map((f) => ({ ...f })),
      store.getFileViews('wt-view'),
    );
    const unmarked = files.find((f) => f.path === 'src/a.ts')!;
    expect(unmarked.viewed).toBe(false);
    expect(unmarked.updatedSinceViewed).toBe(false);
  });
});
