// bun:sqlite persistence. One database in the local app-data directory.
// Bridge state only — never repository files, never the Hermes key.

import { Database } from 'bun:sqlite';
import { join } from 'node:path';
import { now, uuid } from './util';
import type { DiffSnapshot, ReviewThread, ThreadMessage, OperationView } from './shared';

export interface WorktreeRow {
  id: string;
  repo_id: number;
  git_dir: string;
  current_path: string;
  branch: string | null;
  detached_commit: string | null;
  base_ref: string | null;
  linked_session_id: string | null;
  session_title: string | null;
  link_verified: number;
  link_mode: 'api' | 'user';
  path_confirmed: number;
}

export interface RepoRow {
  id: number;
  common_dir: string;
  last_path: string;
}

export function openDb(dbPath: string): Database {
  const db = new Database(dbPath);
  db.exec('PRAGMA journal_mode = WAL;');
  db.exec('PRAGMA foreign_keys = ON;');
  db.exec(`
    CREATE TABLE IF NOT EXISTS repo (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      common_dir TEXT NOT NULL UNIQUE,
      last_path TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS worktree (
      id TEXT PRIMARY KEY,
      repo_id INTEGER NOT NULL REFERENCES repo(id) ON DELETE CASCADE,
      git_dir TEXT NOT NULL,
      current_path TEXT NOT NULL,
      branch TEXT,
      detached_commit TEXT,
      base_ref TEXT,
      linked_session_id TEXT,
      session_title TEXT,
      link_verified INTEGER NOT NULL DEFAULT 0,
      link_mode TEXT NOT NULL DEFAULT 'api',
      path_confirmed INTEGER NOT NULL DEFAULT 0,
      file_views TEXT NOT NULL DEFAULT '{}',
      UNIQUE(repo_id, git_dir)
    );
    CREATE TABLE IF NOT EXISTS session_link (
      session_id TEXT PRIMARY KEY,
      worktree_id TEXT NOT NULL UNIQUE REFERENCES worktree(id) ON DELETE CASCADE
    );
    CREATE TABLE IF NOT EXISTS diff_snapshot (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      worktree_id TEXT NOT NULL REFERENCES worktree(id) ON DELETE CASCADE,
      head TEXT, base TEXT, merge_base TEXT,
      diff_hash TEXT NOT NULL,
      payload TEXT NOT NULL,
      created_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS thread (
      id TEXT PRIMARY KEY,
      worktree_id TEXT NOT NULL REFERENCES worktree(id) ON DELETE CASCADE,
      file_path TEXT NOT NULL,
      anchor_file_path TEXT NOT NULL,
      side TEXT NOT NULL,
      original_line INTEGER NOT NULL,
      current_line INTEGER,
      end_line INTEGER,
      hunk_header TEXT,
      hunk_hash TEXT,
      context_before TEXT,
      context_after TEXT,
      selected_lines TEXT,
      diff_hash TEXT,
      file_hash TEXT,
      state TEXT NOT NULL DEFAULT 'draft',
      needs_review INTEGER NOT NULL DEFAULT 0,
      resolved INTEGER NOT NULL DEFAULT 0,
      anchor_note TEXT,
      op_id TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS thread_message (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      thread_id TEXT NOT NULL REFERENCES thread(id) ON DELETE CASCADE,
      role TEXT NOT NULL,
      body TEXT NOT NULL,
      created_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS operation (
      id TEXT PRIMARY KEY,
      worktree_id TEXT NOT NULL REFERENCES worktree(id) ON DELETE CASCADE,
      thread_id TEXT,
      kind TEXT NOT NULL,
      session_id TEXT NOT NULL,
      payload TEXT NOT NULL,
      state TEXT NOT NULL,
      status_code INTEGER,
      error TEXT,
      delivered TEXT NOT NULL DEFAULT 'unknown',
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS operation_message (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      operation_id TEXT NOT NULL REFERENCES operation(id) ON DELETE CASCADE,
      role TEXT NOT NULL,
      body TEXT NOT NULL,
      created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_thread_worktree ON thread(worktree_id);
    CREATE INDEX IF NOT EXISTS idx_op_worktree ON operation(worktree_id);
  `);
  // v0.2: user-confirmed link mode (explicit override of API workspace proof).
  // Fresh databases already carry the column from CREATE TABLE; existing
  // databases get it here (duplicate-column error is expected and ignored).
  try {
    db.run("ALTER TABLE worktree ADD COLUMN link_mode TEXT NOT NULL DEFAULT 'api'");
  } catch {
    // column already exists
  }
  // v0.3: multi-line comment ranges. Existing databases get the column here.
  try {
    db.run('ALTER TABLE thread ADD COLUMN end_line INTEGER');
  } catch {
    // column already exists
  }
  // v0.4: per-file review progress (path -> diff hash at mark time). Views
  // are only read/written per worktree, so one JSON column beats a table.
  try {
    db.run("ALTER TABLE worktree ADD COLUMN file_views TEXT NOT NULL DEFAULT '{}'");
  } catch {
    // column already exists
  }
  return db;
}

export class Store {
  constructor(private db: Database) {}

  // ---- repo -------------------------------------------------------------
  upsertRepo(commonDir: string, lastPath: string): number {
    const existing = this.db
      .query('SELECT id FROM repo WHERE common_dir = ?')
      .get(commonDir) as { id: number } | null;
    if (existing) {
      this.db.query('UPDATE repo SET last_path = ? WHERE id = ?').run(lastPath, existing.id);
      return existing.id;
    }
    const res = this.db
      .query('INSERT INTO repo (common_dir, last_path) VALUES (?, ?)')
      .run(commonDir, lastPath);
    return Number(res.lastInsertRowid);
  }

  getRepo(commonDir: string): RepoRow | null {
    return (this.db.query('SELECT * FROM repo WHERE common_dir = ?').get(commonDir) as RepoRow) ?? null;
  }

  // ---- worktree ---------------------------------------------------------
  upsertWorktree(row: WorktreeRow): WorktreeRow {
    const existing = this.db
      .query('SELECT id FROM worktree WHERE repo_id = ? AND git_dir = ?')
      .get(row.repo_id, row.git_dir) as { id: string } | null;
    if (existing) {
      this.db
        .query(
          `UPDATE worktree SET current_path = ?, branch = ?, detached_commit = ?, base_ref = ?,
             linked_session_id = ?, session_title = ?, link_verified = ?, path_confirmed = ?
           WHERE id = ?`,
        )
        .run(
          row.current_path,
          row.branch,
          row.detached_commit,
          row.base_ref,
          row.linked_session_id,
          row.session_title,
          row.link_verified,
          row.path_confirmed,
          existing.id,
        );
      return this.getWorktree(existing.id)!;
    }
    const res = this.db
      .query(
        `INSERT INTO worktree (id, repo_id, git_dir, current_path, branch, detached_commit, base_ref,
           linked_session_id, session_title, link_verified, path_confirmed)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        row.id,
        row.repo_id,
        row.git_dir,
        row.current_path,
        row.branch,
        row.detached_commit,
        row.base_ref,
        row.linked_session_id,
        row.session_title,
        row.link_verified,
        row.path_confirmed,
      );
    void res;
    return this.getWorktree(row.id)!;
  }

  getWorktree(id: string): WorktreeRow | null {
    return (this.db.query('SELECT * FROM worktree WHERE id = ?').get(id) as WorktreeRow) ?? null;
  }

  listWorktrees(repoId: number): WorktreeRow[] {
    return this.db.query('SELECT * FROM worktree WHERE repo_id = ?').all(repoId) as WorktreeRow[];
  }

  setBase(id: string, base: string | null) {
    this.db.query('UPDATE worktree SET base_ref = ? WHERE id = ?').run(base, id);
  }

  setPath(id: string, path: string, confirmed: boolean) {
    this.db
      .query('UPDATE worktree SET current_path = ?, path_confirmed = ? WHERE id = ?')
      .run(path, confirmed ? 1 : 0, id);
  }

  setBranchSnapshot(id: string, branch: string | null, detachedCommit: string | null) {
    this.db
      .query('UPDATE worktree SET branch = ?, detached_commit = ? WHERE id = ?')
      .run(branch, detachedCommit, id);
  }

  // ---- session mapping ----------------------------------------------------
  linkSession(worktreeId: string, sessionId: string, title: string | null, verified: boolean, mode: 'api' | 'user' = 'api') {
    const tx = this.db.transaction(() => {
      this.db.query('DELETE FROM session_link WHERE worktree_id = ?').run(worktreeId);
      this.db
        .query('INSERT OR REPLACE INTO session_link (session_id, worktree_id) VALUES (?, ?)')
        .run(sessionId, worktreeId);
      this.db
        .query(
          'UPDATE worktree SET linked_session_id = ?, session_title = ?, link_verified = ?, link_mode = ? WHERE id = ?',
        )
        .run(sessionId, title, verified ? 1 : 0, mode, worktreeId);
    });
    tx();
  }

  unlinkSession(worktreeId: string) {
    const tx = this.db.transaction(() => {
      this.db.query('DELETE FROM session_link WHERE worktree_id = ?').run(worktreeId);
      this.db
        .query(
          'UPDATE worktree SET linked_session_id = NULL, session_title = NULL, link_verified = 0 WHERE id = ?',
        )
        .run(worktreeId);
    });
    tx();
  }

  sessionOwner(sessionId: string): string | null {
    const r = this.db
      .query('SELECT worktree_id FROM session_link WHERE session_id = ?')
      .get(sessionId) as { worktree_id: string } | null;
    return r?.worktree_id ?? null;
  }

  setLinkVerified(worktreeId: string, verified: boolean) {
    this.db
      .query('UPDATE worktree SET link_verified = ? WHERE id = ?')
      .run(verified ? 1 : 0, worktreeId);
  }

  // ---- file views ----------------------------------------------------------
  // Per-file review progress, one JSON column on the worktree row: a map of
  // file path -> diff content hash at the moment the reviewer marked it. A
  // later hash means new updates, so the file reads as unviewed again.
  getFileViews(worktreeId: string): Map<string, string> {
    const row = this.db
      .query('SELECT file_views FROM worktree WHERE id = ?')
      .get(worktreeId) as { file_views: string } | null;
    try {
      return new Map(Object.entries(JSON.parse(row?.file_views ?? '{}') as Record<string, string>));
    } catch {
      return new Map();
    }
  }

  setFileViews(worktreeId: string, views: Map<string, string>) {
    this.db
      .query('UPDATE worktree SET file_views = ? WHERE id = ?')
      .run(JSON.stringify(Object.fromEntries(views)), worktreeId);
  }

  // ---- diff snapshots ----------------------------------------------------
  saveDiffSnapshot(worktreeId: string, snap: DiffSnapshot) {
    this.db
      .query(
        `INSERT INTO diff_snapshot (worktree_id, head, base, merge_base, diff_hash, payload, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(worktreeId, snap.head, snap.base, snap.mergeBase, snap.diffHash, JSON.stringify(snap), snap.computedAt);
    // keep only the latest snapshot per worktree
    this.db
      .query(
        `DELETE FROM diff_snapshot WHERE worktree_id = ? AND id NOT IN
           (SELECT id FROM diff_snapshot WHERE worktree_id = ? ORDER BY id DESC LIMIT 1)`,
      )
      .run(worktreeId, worktreeId);
  }

  latestDiffSnapshot(worktreeId: string): DiffSnapshot | null {
    const row = this.db
      .query('SELECT payload FROM diff_snapshot WHERE worktree_id = ? ORDER BY id DESC LIMIT 1')
      .get(worktreeId) as { payload: string } | null;
    return row ? (JSON.parse(row.payload) as DiffSnapshot) : null;
  }

  // ---- threads ------------------------------------------------------------
  insertThread(t: Omit<ReviewThread, 'messages' | 'opId'>): ReviewThread {
    this.db
      .query(
        `INSERT INTO thread (id, worktree_id, file_path, anchor_file_path, side, original_line, current_line,
           end_line, hunk_header, hunk_hash, context_before, context_after, selected_lines, diff_hash, file_hash,
           state, needs_review, resolved, anchor_note, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        t.id,
        t.worktreeId,
        t.filePath,
        t.anchorFilePath,
        t.side,
        t.originalLine,
        t.currentLine,
        t.endLine,
        t.hunkHeader,
        t.hunkHash,
        JSON.stringify(t.contextBefore),
        JSON.stringify(t.contextAfter),
        JSON.stringify(t.selectedLines),
        t.diffHash,
        t.fileHash,
        t.state,
        t.needsReview ? 1 : 0,
        t.resolved ? 1 : 0,
        t.anchorNote,
        t.createdAt,
        t.updatedAt,
      );
    return this.getThread(t.id)!;
  }

  getThread(id: string): ReviewThread | null {
    const row = this.db.query('SELECT * FROM thread WHERE id = ?').get(id) as
      | (Record<string, unknown> & { id: string })
      | null;
    if (!row) return null;
    return this.rowToThread(row);
  }

  listThreads(worktreeId: string): ReviewThread[] {
    const rows = this.db.query('SELECT * FROM thread WHERE worktree_id = ?').all(worktreeId) as Array<
      Record<string, unknown> & { id: string }
    >;
    return rows.map((r) => this.rowToThread(r));
  }

  private rowToThread(row: Record<string, unknown> & { id: string }): ReviewThread {
    const messages = this.db
      .query('SELECT * FROM thread_message WHERE thread_id = ? ORDER BY id ASC')
      .all(row.id) as ThreadMessage[];
    return {
      id: row.id,
      worktreeId: row.worktree_id as string,
      filePath: row.file_path as string,
      anchorFilePath: row.anchor_file_path as string,
      side: row.side as 'old' | 'new',
      originalLine: row.original_line as number,
      currentLine: row.current_line as number | null,
      endLine: (row.end_line as number | null) ?? null,
      hunkHeader: row.hunk_header as string | null,
      hunkHash: row.hunk_hash as string | null,
      contextBefore: JSON.parse((row.context_before as string) ?? '[]'),
      contextAfter: JSON.parse((row.context_after as string) ?? '[]'),
      selectedLines: JSON.parse((row.selected_lines as string) ?? '[]'),
      diffHash: row.diff_hash as string | null,
      fileHash: row.file_hash as string | null,
      state: row.state as 'draft' | 'submitted',
      needsReview: (row.needs_review as number) === 1,
      resolved: (row.resolved as number) === 1,
      anchorNote: row.anchor_note as string | null,
      createdAt: row.created_at as number,
      updatedAt: row.updated_at as number,
      messages,
      opId: row.op_id as string | null,
    };
  }

  updateThread(
    id: string,
    patch: Partial<{
      filePath: string;
      currentLine: number | null;
      endLine: number | null;
      hunkHeader: string | null;
      hunkHash: string | null;
      contextBefore: string[];
      contextAfter: string[];
      selectedLines: string[];
      diffHash: string | null;
      fileHash: string | null;
      state: 'draft' | 'submitted';
      needsReview: boolean;
      resolved: boolean;
      anchorNote: string | null;
      opId: string | null;
    }>,
  ) {
    const cur = this.getThread(id);
    if (!cur) return;
    const next = { ...cur, ...patch };
    this.db
      .query(
        `UPDATE thread SET file_path = ?, current_line = ?, hunk_header = ?, hunk_hash = ?,
           context_before = ?, context_after = ?, selected_lines = ?, diff_hash = ?, file_hash = ?,
           state = ?, needs_review = ?, resolved = ?, anchor_note = ?, op_id = ?, end_line = ?, updated_at = ?
         WHERE id = ?`,
      )
      .run(
        next.filePath,
        next.currentLine,
        next.hunkHeader,
        next.hunkHash,
        JSON.stringify(next.contextBefore),
        JSON.stringify(next.contextAfter),
        JSON.stringify(next.selectedLines),
        next.diffHash,
        next.fileHash,
        next.state,
        next.needsReview ? 1 : 0,
        next.resolved ? 1 : 0,
        next.anchorNote,
        next.opId,
        next.endLine,
        now(),
        id,
      );
  }

  addThreadMessage(threadId: string, role: 'user' | 'hermes', body: string): ThreadMessage {
    const res = this.db
      .query('INSERT INTO thread_message (thread_id, role, body, created_at) VALUES (?, ?, ?, ?)')
      .run(threadId, role, body, now());
    return {
      id: Number(res.lastInsertRowid),
      role,
      body,
      createdAt: now(),
    };
  }

  // ---- operations ---------------------------------------------------------
  insertOperation(op: {
    id: string;
    worktreeId: string;
    threadId: string | null;
    kind: 'clarify' | 'submit';
    sessionId: string;
    payload: unknown;
    state: OperationView['state'];
  }): OperationView {
    this.db
      .query(
        `INSERT INTO operation (id, worktree_id, thread_id, kind, session_id, payload, state, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        op.id,
        op.worktreeId,
        op.threadId,
        op.kind,
        op.sessionId,
        JSON.stringify(op.payload),
        op.state,
        now(),
        now(),
      );
    return this.getOperation(op.id)!;
  }

  getOperation(id: string): OperationView | null {
    const row = this.db.query('SELECT * FROM operation WHERE id = ?').get(id) as
      | (Record<string, unknown> & { id: string })
      | null;
    if (!row) return null;
    const reply = this.db
      .query(
        "SELECT body FROM operation_message WHERE operation_id = ? AND role = 'hermes' ORDER BY id DESC LIMIT 1",
      )
      .get(id) as { body: string } | null;
    const marker = id;
    return {
      id: row.id,
      worktreeId: row.worktree_id as string,
      threadId: row.thread_id as string | null,
      kind: row.kind as 'clarify' | 'submit',
      sessionId: row.session_id as string,
      state: row.state as OperationView['state'],
      statusCode: row.status_code as number | null,
      error: row.error as string | null,
      createdAt: row.created_at as number,
      updatedAt: row.updated_at as number,
      replyText: reply?.body ?? null,
      marker,
      delivered: (row.delivered as OperationView['delivered']) ?? 'unknown',
    };
  }

  listOperations(worktreeId: string): OperationView[] {
    const rows = this.db
      .query('SELECT id FROM operation WHERE worktree_id = ? ORDER BY created_at DESC')
      .all(worktreeId) as { id: string }[];
    return rows.map((r) => this.getOperation(r.id)!).filter(Boolean);
  }

  getOperationPayload(id: string): unknown {
    const row = this.db.query('SELECT payload FROM operation WHERE id = ?').get(id) as
      | { payload: string }
      | null;
    if (!row) return null;
    try {
      return JSON.parse(row.payload);
    } catch {
      return null;
    }
  }

  updateOperation(
    id: string,
    patch: Partial<{
      state: OperationView['state'];
      statusCode: number | null;
      error: string | null;
      delivered: OperationView['delivered'];
      replyText: string;
    }>,
  ) {
    const fields: string[] = [];
    const vals: (string | number | null)[] = [];
    if (patch.state !== undefined) {
      fields.push('state = ?');
      vals.push(patch.state);
    }
    if (patch.statusCode !== undefined) {
      fields.push('status_code = ?');
      vals.push(patch.statusCode);
    }
    if (patch.error !== undefined) {
      fields.push('error = ?');
      vals.push(patch.error);
    }
    if (patch.delivered !== undefined) {
      fields.push('delivered = ?');
      vals.push(patch.delivered);
    }
    if (patch.replyText !== undefined) {
      const row = this.db
        .query("SELECT id FROM operation_message WHERE operation_id = ? AND role = 'hermes'")
        .get(id) as { id: number } | null;
      if (row) {
        this.db
          .query('UPDATE operation_message SET body = ? WHERE id = ?')
          .run(patch.replyText, row.id);
      } else {
        this.db
          .query('INSERT INTO operation_message (operation_id, role, body, created_at) VALUES (?, ?, ?, ?)')
          .run(id, 'hermes', patch.replyText, now());
      }
    }
    if (fields.length > 0) {
      this.db
        .query(`UPDATE operation SET ${fields.join(', ')}, updated_at = ? WHERE id = ?`)
        .run(...vals, now(), id);
    }
  }
}

export function dbPath(dataDir: string): string {
  return join(dataDir, 'review.db');
}
