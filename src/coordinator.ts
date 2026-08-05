// Per-worktree coordinator: independent state machine, watcher, diff pipeline,
// and error isolation per worktree. Parallel worktrees never share mutable
// review state.

import { watch, FSWatcher } from 'node:fs';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { Store } from './db';
import { computeDiff, statusFingerprint, ComputedDiff } from './diff';
import { scanStatus, StatusScan } from './worktrees';
import { Logger, debounce, now } from './util';
import type { DiffSnapshot, ReviewThread, BridgeState } from './shared';

export type WorktreeEvents = {
  state: (wtId: string) => void;
  diff: (wtId: string, snap: DiffSnapshot) => void;
};

export interface CoordinatorOptions {
  store: Store;
  logger: Logger;
  onEvent: WorktreeEvents;
}

const MAX_RECOMPUTE_PASSES = 2;

export class WorktreeCoordinator {
  readonly id: string;
  path: string;
  state: BridgeState = 'idle';
  lastRefresh: number | null = null;
  errors: string[] = [];
  diff: DiffSnapshot | null = null;
  status: StatusScan | null = null;
  recomputeRequested = false;
  computing = false;
  watcher: FSWatcher | null = null;
  private scheduleTimer: ReturnType<typeof setTimeout> | null = null;
  private scheduleDebounced: () => void;

  constructor(
    id: string,
    path: string,
    private opts: CoordinatorOptions,
  ) {
    this.id = id;
    this.path = path;
    this.scheduleDebounced = debounce(() => void this.runDiffPass(), 250);
  }

  get store(): Store {
    return this.opts.store;
  }

  // ---- state machine ------------------------------------------------------
  setState(s: BridgeState) {
    if (this.state !== s) {
      this.state = s;
      this.opts.onEvent.state(this.id);
    }
  }

  pushError(msg: string) {
    this.errors.push(msg);
    if (this.errors.length > 5) this.errors.shift();
    this.opts.onEvent.state(this.id);
  }

  clearErrors() {
    if (this.errors.length) {
      this.errors = [];
      this.opts.onEvent.state(this.id);
    }
  }

  // ---- watcher ------------------------------------------------------------
  startWatcher() {
    this.stopWatcher();
    try {
      this.watcher = watch(this.path, { recursive: true }, (_event, filename) => {
        // Ignore our own bookkeeping noise and the .git dir itself (the
        // worktree's .git is a file or a dir we never write to).
        if (typeof filename === 'string' && filename.includes('.git')) return;
        this.requestRefresh();
      });
      this.watcher.on('error', (e) => {
        this.pushError(`watcher error: ${String(e)}`);
        // Retry once after a short delay.
        setTimeout(() => this.startWatcher(), 3000);
      });
    } catch (e) {
      this.pushError(`cannot watch ${this.path}: ${String(e)}`);
    }
  }

  stopWatcher() {
    if (this.watcher) {
      try {
        this.watcher.close();
      } catch {
        /* ignore */
      }
      this.watcher = null;
    }
  }

  requestRefresh() {
    // One active diff calculation per worktree; queued stale calculations
    // are replaced by the latest request.
    this.recomputeRequested = true;
    this.scheduleDebounced();
  }

  // ---- diff pipeline -------------------------------------------------------
  async runDiffPass() {
    if (this.computing) {
      this.recomputeRequested = true; // coalesce: latest request wins
      return;
    }
    this.computing = true;
    try {
      let pass = 0;
      let last: ComputedDiff | null = null;
      let fingerprintBefore = '';
      while (pass < MAX_RECOMPUTE_PASSES) {
        this.recomputeRequested = false;
        try {
          fingerprintBefore = await statusFingerprint(this.path, this.opts.logger);
        } catch (e) {
          this.pushError(`status fingerprint failed: ${String(e)}`);
          return;
        }
        last = await this.computeSnapshot();
        if (!this.recomputeRequested) {
          // Files changed during calculation?
          let fingerprintAfter = '';
          try {
            fingerprintAfter = await statusFingerprint(this.path, this.opts.logger);
          } catch {
            fingerprintAfter = '';
          }
          if (fingerprintAfter && fingerprintAfter !== fingerprintBefore) {
            this.recomputeRequested = true; // discard result, calculate once more
            continue;
          }
        }
        pass++;
        if (!this.recomputeRequested) break;
      }
      if (last) {
        await this.commitSnapshot(last);
      }
    } finally {
      this.computing = false;
      if (this.recomputeRequested) {
        this.scheduleDebounced();
      }
    }
  }

  private async computeSnapshot(): Promise<ComputedDiff | null> {
    const row = this.store.getWorktree(this.id);
    if (!row) return null;
    const base = row.base_ref;
    const head = this.status?.head ?? null;
    if (!base) {
      // No base selected: no diff, but keep status counts current.
      this.clearErrors();
      this.opts.onEvent.state(this.id);
      return null;
    }
    try {
      const computed = await computeDiff(this.path, base, head ?? '', this.opts.logger);
      computed.snapshot.worktreeId = this.id;
      return computed;
    } catch (e) {
      this.pushError(`diff failed: ${String(e)}`);
      this.opts.onEvent.state(this.id);
      return null;
    }
  }

  private async commitSnapshot(computed: ComputedDiff) {
    const snap = computed.snapshot;
    const previousHash = this.diff?.diffHash ?? null;
    this.diff = snap;
    this.lastRefresh = now();
    this.clearErrors();
    if (snap.diffHash !== previousHash) {
      this.store.saveDiffSnapshot(this.id, snap);
      // Re-anchor threads against the new snapshot.
      const threads = this.store.listThreads(this.id);
      for (const t of threads) this.reAnchorThread(t, snap);
      this.opts.onEvent.diff(this.id, snap);
    }
    this.opts.onEvent.state(this.id);
  }

  // ---- thread anchoring ----------------------------------------------------
  // Preserve a thread only when its hunk hash and exact context are unchanged.
  // Update the displayed line when the unchanged hunk moved. Mark needs review
  // when the hunk changed, context disappeared or is ambiguous, or a rename is
  // not unambiguous. Never move by line-number proximity alone.
  reAnchorThread(t: ReviewThread, snap: DiffSnapshot) {
    const store = this.store;
    let file = snap.files.find((f) => f.path === t.filePath);
    if (!file && t.anchorFilePath !== t.filePath) {
      file = snap.files.find((f) => f.path === t.anchorFilePath);
    }
    if (!file && t.hunkHash) {
      // Rename support: only when git reports an unambiguous rename to a file
      // that still carries the thread's hunk hash.
      const renamed = snap.files.filter(
        (f) => f.status === 'renamed' && f.oldPath === t.anchorFilePath && f.hunks.some((h) => h.hash === t.hunkHash),
      );
      if (renamed.length === 1) file = renamed[0];
    }
    if (!file) {
      store.updateThread(t.id, {
        needsReview: true,
        anchorNote: 'File no longer present in the diff',
      });
      return;
    }
    const hunk = file.hunks.find((h) => h.hash === t.hunkHash);
    if (!hunk) {
      store.updateThread(t.id, {
        needsReview: true,
        anchorNote: 'Hunk changed or removed',
      });
      return;
    }
    // Exact context match within the unchanged hunk (the hunk may have moved).
    const ctx = [...t.contextBefore, ...t.selectedLines, ...t.contextAfter];
    const matches: number[] = [];
    for (let i = 0; i + ctx.length <= hunk.lines.length; i++) {
      let ok = true;
      for (let j = 0; j < ctx.length; j++) {
        const want = ctx[j];
        const got = hunk.lines[i + j].content;
        const sideOk =
          j < t.contextBefore.length || j >= t.contextBefore.length + t.selectedLines.length;
        // Context lines must match content on the same side numbering.
        if (got !== want) {
          ok = false;
          break;
        }
        void sideOk;
      }
      if (ok) matches.push(i);
    }
    if (matches.length !== 1) {
      store.updateThread(t.id, {
        needsReview: true,
        anchorNote:
          matches.length === 0
            ? 'Context disappeared'
            : 'Context matches multiple locations',
      });
      return;
    }
    const anchorIdx = matches[0] + t.contextBefore.length;
    const line = hunk.lines[anchorIdx];
    const newCurrent =
      t.side === 'new'
        ? line.newLine ?? t.currentLine
        : line.oldLine ?? t.currentLine;
    const moved = newCurrent !== null && newCurrent !== t.currentLine;
    // A range keeps its extent: the end line is the last selected line.
    const endIdx = anchorIdx + t.selectedLines.length - 1;
    const endLine = hunk.lines[endIdx];
    const newEnd =
      t.side === 'new'
        ? endLine.newLine ?? t.endLine
        : endLine.oldLine ?? t.endLine;
    const rangeLabel =
      newEnd !== null && newEnd !== newCurrent
        ? `lines ${newCurrent}–${newEnd}`
        : `line ${newCurrent}`;
    store.updateThread(t.id, {
      filePath: file.path,
      currentLine: newCurrent,
      endLine: newEnd === newCurrent ? null : newEnd,
      needsReview: false,
      anchorNote: moved ? `Hunk moved; ${rangeLabel} updated` : null,
    });
  }
}

// Watches the repository's worktree administration area for add/remove events.
export class AdminWatcher {
  private watcher: FSWatcher | null = null;
  private onChanged: () => void;

  constructor(
    private commonDir: string,
    onChanged: () => void,
    private logger: Logger,
  ) {
    this.onChanged = onChanged;
  }

  start() {
    const admin = join(this.commonDir, 'worktrees');
    const target = existsSync(admin) ? admin : this.commonDir;
    try {
      // recursive: git worktree move rewrites files INSIDE an existing
      // worktrees/<name>/ entry; non-recursive watching misses that.
      this.watcher = watch(target, { recursive: true }, () => this.onChanged());
      this.watcher.on('error', () => {
        /* rescan interval covers failures */
      });
    } catch {
      /* rescan interval covers failures */
    }
  }

  stop() {
    if (this.watcher) {
      try {
        this.watcher.close();
      } catch {
        /* ignore */
      }
      this.watcher = null;
    }
  }
}
