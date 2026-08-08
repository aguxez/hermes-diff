// Bun host process: owns Bun.serve, serves the React client and local
// JSON/event endpoints, runs git (read-only), owns SQLite and watchers,
// holds the Hermes bearer key, calls Hermes HTTP/SSE.

import { readFileSync, existsSync, statSync } from 'node:fs';
import { join, extname, normalize } from 'node:path';
import { Store } from './db';
import { HermesClient, HermesHttpError } from './hermes/client';
import { runContractGate, sessionWorkspaceMatches } from './hermes/contract';
import { WorktreeCoordinator, AdminWatcher, statusSignature } from './coordinator';
import { askClarification, submitReview, retryOperation, FlowError } from './flows';
import {
  resolveRepo,
  listWorktrees,
  resolveIdentity,
  scanStatus,
  resolveBase,
  worktreeExists,
  type WorktreeEntry,
} from './worktrees';
import { createSecurityContext, requireCsrf, validBaseRef, containedPath } from './security';
import { resolveThreadSelection } from './diff';
import { applyFileViews, fileViewState } from './views';
import { Logger, now, shortId, sha256Hex } from './util';
import { git } from './git';
import type {
  DashboardState,
  WorktreeState,
  ContractResult,
  DiffSnapshot,
  ReviewThread,
  OperationView,
  HermesSessionSummary,
  SetupInfo,
} from './shared';
import { APP_VERSION, APP_NAME } from './config';

const RESCAN_INTERVAL_MS = 5 * 60_000;
const WORKTREE_POLL_MS = 30_000;

export interface ServerDeps {
  store: Store;
  hermes: HermesClient | null;
  logger: Logger;
  keyPresent: boolean;
  keySource: string | null;
  dataDir: string;
  apiUrl: string;
  dev: boolean;
  distDir: string;
  buildClient: () => Promise<void>;
}

type JsonValue = string | number | boolean | null | JsonValue[] | { [k: string]: JsonValue };

interface WtRuntime {
  coordinator: WorktreeCoordinator;
  entry: WorktreeEntry | null;
  status: Awaited<ReturnType<typeof scanStatus>> | null;
  baseInfo: { baseOid: string | null; mergeBase: string | null; ahead: number; behind: number } | null;
}

export class ReviewServer {
  private store: Store;
  private hermes: HermesClient | null;
  private logger: Logger;
  private dev: boolean;
  private distDir: string;
  private buildClient: () => Promise<void>;
  private security = createSecurityContext(0);
  private commonDir: string | null = null;
  private repoPath: string | null = null;
  private repoValid = false;
  private repoError: string | null = null;
  private repoId: number | null = null;
  private rts = new Map<string, WtRuntime>();
  private adminWatcher: AdminWatcher | null = null;
  private rescanTimer: ReturnType<typeof setInterval> | null = null;
  private pollTimer: ReturnType<typeof setInterval> | null = null;
  private lastWorktreeFingerprint: string | null = null;
  private contract: ContractResult | null = null;
  private contractRunning = false;
  private sseClients = new Set<ReadableStreamDefaultController<Uint8Array>>();
  private sessionBusy = new Set<string>();
  private relinkLocked = new Set<string>();
  private setup: SetupInfo;

  constructor(private deps: ServerDeps) {
    this.store = deps.store;
    this.hermes = deps.hermes;
    this.logger = deps.logger;
    this.dev = deps.dev;
    this.distDir = deps.distDir;
    this.buildClient = deps.buildClient;
    this.setup = {
      apiUrl: deps.apiUrl,
      keyPresent: deps.keyPresent,
      keySource: deps.keySource,
      dataDir: deps.dataDir,
      version: APP_VERSION,
    };
  }

  // ---- lifecycle -----------------------------------------------------------
  private bunServer: ReturnType<typeof Bun.serve> | null = null;

  async start(repoPath: string, port: number, host: string) {
    this.security = createSecurityContext(port);

    // Repository validation (read-only).
    const repo = await resolveRepo(repoPath, this.logger);
    this.repoValid = repo.valid;
    this.repoError = repo.error;
    if (repo.valid) {
      this.commonDir = repo.commonDir;
      this.repoPath = repo.repoRoot;
      this.repoId = this.store.upsertRepo(repo.commonDir, repo.repoRoot);
    }

    await this.buildClient();

    // Contract gate (Phase 0) — non-blocking for startup.
    void this.runContractGate();

    if (this.repoValid) {
      await this.rescanWorktrees(true);
      this.startAdminWatcher();
      this.rescanTimer = setInterval(() => void this.rescanWorktrees(), RESCAN_INTERVAL_MS);
      this.rescanTimer.unref?.();
      // Deterministic add/remove/move detection: the admin-dir FSEvents
      // watcher can lag, so a low-frequency worktree-list poll catches
      // changes without waking the process every few seconds.
      await this.pollWorktreeList(); // seed the baseline now
      this.pollTimer = setInterval(() => void this.pollWorktreeList(), WORKTREE_POLL_MS);
      this.pollTimer.unref?.();
    }

    this.bunServer = Bun.serve({
      hostname: host,
      port,
      fetch: (req) => this.handle(req),
      error: (err) => {
        this.logger.error(`server error: ${String(err)}`);
        return new Response('Internal error', { status: 500 });
      },
    });

    this.logger.info(
      `hermes-review ${APP_VERSION} listening on http://${host}:${port} repo=${repoPath}`,
    );
  }

  async stop() {
    this.adminWatcher?.stop();
    if (this.rescanTimer) clearInterval(this.rescanTimer);
    if (this.pollTimer) clearInterval(this.pollTimer);
    for (const rt of this.rts.values()) rt.coordinator.stopWatcher();
    for (const c of this.sseClients) {
      try {
        c.close();
      } catch {
        /* ignore */
      }
    }
    try {
      this.bunServer?.stop(true);
    } catch {
      /* ignore */
    }
  }

  // ---- contract gate ---------------------------------------------------------
  private async runContractGate() {
    if (this.contractRunning) return;
    this.contractRunning = true;
    try {
      if (!this.hermes) {
        this.contract = {
          status: 'blocked',
          checkedAt: Date.now(),
          hermesReachable: false,
          authOk: false,
          capabilities: null,
          checks: [
            {
              id: 'key',
              label: 'API server key available',
              ok: false,
              detail: 'Set API_SERVER_KEY or add it to the macOS keychain (hermes-review / api-server-key).',
            },
          ],
          gap: null,
          messageFlowsEnabled: false,
        };
      } else {
        this.contract = await runContractGate(this.hermes, this.logger);
      }
    } catch (e) {
      this.logger.error(`contract gate crashed: ${String(e)}`);
      this.contract = {
        status: 'blocked',
        checkedAt: Date.now(),
        hermesReachable: false,
        authOk: false,
        capabilities: null,
        checks: [{ id: 'gate', label: 'Contract gate', ok: false, detail: String(e) }],
        gap: null,
        messageFlowsEnabled: false,
      };
    } finally {
      this.contractRunning = false;
      this.publishState();
    }
  }

  // Flows are allowed whenever Hermes is reachable and authenticated; the
  // per-link verification (API proof OR explicit user confirmation) is the
  // worktree-level gate. `contract.messageFlowsEnabled` separately reports
  // whether the API itself proves workspaces (badge truth, not a flow gate).
  private flowsAllowed(): boolean {
    return this.contract?.hermesReachable === true && this.contract?.authOk === true;
  }

  // ---- worktree discovery -----------------------------------------------------
  private rescanning = false;
  private async rescanWorktrees(force = false) {
    if (this.rescanning) return;
    this.rescanning = true;
    try {
      await this.rescanWorktreesInner(force);
    } finally {
      this.rescanning = false;
    }
  }

  private async rescanWorktreesInner(force: boolean) {
    if (!this.repoValid || !this.repoPath || this.repoId === null) return;
    let entries: WorktreeEntry[];
    try {
      entries = await listWorktrees(this.repoPath, this.logger);
    } catch (e) {
      this.logger.error(`worktree list failed: ${String(e)}`);
      return;
    }
    const seen = new Set<string>();
    let stateChanged = false;
    for (const entry of entries) {
      const identity = await resolveIdentity(entry.path, this.logger);
      if (!identity) continue;
      seen.add(identity.id);
      const wt = this.store.getWorktree(identity.id);
      const existingRt = this.rts.get(identity.id);
      const previousEntry = existingRt?.entry ?? null;
      const previousStatus = existingRt?.status ?? null;
      const previousBaseInfo = existingRt?.baseInfo ?? null;
      const isNew = !wt;
      const knownPath = wt?.current_path ?? null;
      const moved = knownPath !== null && knownPath !== entry.path && worktreeExists(knownPath) === false;
      const pathChanged = knownPath !== null && knownPath !== entry.path;
      const needsConfirm = isNew ? false : pathChanged && !moved ? false : moved;

      let baseRef = wt?.base_ref ?? null;
      if (isNew && !baseRef) {
        // Conservative default: the repository default branch if it exists.
        baseRef = await this.defaultBranch(entry.path);
      }
      let branch: string | null = null;
      let detachedCommit: string | null = null;
      let status: Awaited<ReturnType<typeof scanStatus>> | null = null;
      let baseInfo: WtRuntime['baseInfo'] = null;
      try {
        status = await scanStatus(entry.path, this.logger);
        branch = status.branch;
        detachedCommit = status.head;
        if (baseRef) {
          baseInfo = await resolveBase(entry.path, baseRef, this.logger);
        }
      } catch (e) {
        this.logger.warn(`status scan failed for ${entry.path}: ${String(e)}`);
      }

      const statusChanged = statusSignature(previousStatus) !== statusSignature(status);
      const baseChanged = JSON.stringify(previousBaseInfo) !== JSON.stringify(baseInfo);
      const entryChanged = JSON.stringify(previousEntry) !== JSON.stringify(entry);
      const shouldRefresh = force || isNew || !existingRt || pathChanged || statusChanged || baseChanged || entryChanged;
      if (isNew || !existingRt || pathChanged || statusChanged || baseChanged || entryChanged) {
        stateChanged = true;
      }

      const row = this.store.upsertWorktree({
        id: identity.id,
        repo_id: this.repoId,
        git_dir: identity.gitDir,
        current_path: entry.path,
        branch,
        detached_commit: detachedCommit,
        base_ref: baseRef,
        linked_session_id: wt?.linked_session_id ?? null,
        session_title: wt?.session_title ?? null,
        link_verified: wt?.link_verified ?? 0,
        link_mode: wt?.link_mode ?? 'api',
        path_confirmed: needsConfirm ? 0 : 1,
      });

      let rt = this.rts.get(identity.id);
      if (!rt) {
        rt = {
          coordinator: new WorktreeCoordinator(identity.id, entry.path, {
            store: this.store,
            logger: this.logger,
            onEvent: {
              state: () => this.publishState(),
              diff: () => this.publishDiffHint(identity.id),
            },
          }),
          entry,
          status,
          baseInfo,
        };
        this.rts.set(identity.id, rt);
      } else {
        rt.entry = entry;
        rt.status = status;
        rt.baseInfo = baseInfo;
        rt.coordinator.path = entry.path;
        rt.coordinator.status = status;
        if (needsConfirm && !rt.coordinator.errors.includes('Worktree path moved; confirm the new path')) {
          rt.coordinator.pushError('Worktree path moved; confirm the new path');
        }
      }
      if (pathChanged && !needsConfirm && row.path_confirmed) {
        this.store.setPath(identity.id, entry.path, true);
      }
      // Branch snapshots never alter the mapping.
      this.store.setBranchSnapshot(identity.id, branch, detachedCommit);

      // Re-verify link against current path when the worktree moved.
      if (row.linked_session_id && (isNew || moved)) {
        this.verifyLink(identity.id, row.linked_session_id);
      }

      rt.coordinator.startWatcher();
      if (shouldRefresh) rt.coordinator.requestRefresh();
    }

    // Removed worktrees stay in history but become unavailable.
    for (const [id, rt] of this.rts) {
      if (!seen.has(id)) {
        const wasPresent = rt.entry !== null || rt.status !== null || rt.baseInfo !== null;
        rt.coordinator.stopWatcher();
        rt.entry = null;
        rt.status = null;
        rt.baseInfo = null;
        if (wasPresent) {
          stateChanged = true;
          rt.coordinator.pushError('Worktree no longer present');
        }
      }
    }
    if (stateChanged) this.publishState();
  }

  private async defaultBranch(worktreePath: string): Promise<string | null> {
    for (const cand of ['main', 'master']) {
      const bi = await resolveBase(worktreePath, cand, this.logger);
      if (bi.baseOid) return cand;
    }
    return null;
  }

  private async pollWorktreeList() {
    if (!this.repoValid || !this.repoPath) return;
    try {
      const r = await git(['worktree', 'list', '--porcelain', '-z'], { cwd: this.repoPath }, this.logger);
      const fp = sha256Hex(r.stdout);
      const changed = this.lastWorktreeFingerprint !== null && fp !== this.lastWorktreeFingerprint;
      this.lastWorktreeFingerprint = fp;
      if (changed) {
        this.logger.debug('worktree list changed; rescanning');
        await this.rescanWorktrees();
      }
    } catch {
      /* repo may be gone; the slow rescan reports it */
    }
  }

  private startAdminWatcher() {
    if (!this.commonDir) return;
    this.adminWatcher?.stop();
    this.adminWatcher = new AdminWatcher(this.commonDir, () => void this.rescanWorktrees(), this.logger);
    this.adminWatcher.start();
  }

  // ---- session link -----------------------------------------------------------
  private async verifyLink(worktreeId: string, sessionId: string) {
    if (!this.hermes) {
      this.store.setLinkVerified(worktreeId, false);
      return;
    }
    try {
      const s = await this.hermes.getSession(sessionId);
      const wt = this.store.getWorktree(worktreeId);
      if (!wt) return;
      const matches = s !== null && s.hasWorkspaceProof && sessionWorkspaceMatches(s.workspace, wt.current_path);
      this.store.setLinkVerified(worktreeId, matches);
      if (s?.title) {
        this.store.linkSession(worktreeId, sessionId, s.title, matches);
      }
    } catch (e) {
      this.logger.warn(`link verification failed for ${sessionId}: ${String(e)}`);
    }
  }

  // ---- dashboard state ----------------------------------------------------------
  private buildWorktreeState(id: string): WorktreeState | null {
    const rt = this.rts.get(id);
    const row = this.store.getWorktree(id);
    if (!rt || !row) return null;
    const diff = rt.coordinator.diff;
    const threads = this.store.listThreads(id);
    const ops = this.store.listOperations(id);
    const contractBlocked = !this.flowsAllowed();
    const unverified = row.link_verified === 0 && row.linked_session_id !== null;
    const sessionBusy = row.linked_session_id ? this.sessionBusy.has(row.linked_session_id) : false;
    const relinkLocked = this.relinkLocked.has(id) || sessionBusy;

    const draft = threads.filter((t) => t.state === 'draft' && !t.resolved);
    const submittedUnresolved = threads.filter((t) => t.state === 'submitted' && !t.resolved);
    const needsReview = threads.filter((t) => t.needsReview);
    const resolved = threads.filter((t) => t.resolved);

    let linkBlockedReason: string | null = null;
    if (row.path_confirmed === 0) linkBlockedReason = 'Worktree path changed; confirm it first';
    else if (!row.linked_session_id) linkBlockedReason = null; // unlinked is valid
    else if (contractBlocked) linkBlockedReason = 'Hermes message flows blocked by the contract gate';
    else if (unverified) linkBlockedReason = 'Session workspace not verified against this worktree';
    else if (relinkLocked) linkBlockedReason = 'A turn is in flight for this session';

    const ready = !(row.path_confirmed === 0) && row.linked_session_id !== null && row.link_verified === 1 && diff !== null;
    const readyForDraftPR =
      ready && draft.length === 0 && needsReview.length === 0 && submittedUnresolved.length === 0;

    let readyReason: string | null = null;
    if (!readyForDraftPR) {
      if (row.path_confirmed === 0) readyReason = 'Path confirmation required';
      else if (!row.linked_session_id) readyReason = 'No session linked';
      else if (row.link_verified === 0) readyReason = 'Link not verified';
      else if (!diff) readyReason = 'No diff (select a base)';
      else if (draft.length > 0) readyReason = `${draft.length} draft thread(s)`;
      else if (needsReview.length > 0) readyReason = `${needsReview.length} thread(s) need review`;
      else if (submittedUnresolved.length > 0) readyReason = `${submittedUnresolved.length} unresolved submitted thread(s)`;
    }

    let addedLines = 0;
    let deletedLines = 0;
    for (const f of diff?.files ?? []) {
      for (const h of f.hunks) {
        for (const l of h.lines) {
          if (l.type === 'add') addedLines++;
          else if (l.type === 'del') deletedLines++;
        }
      }
    }
    const views = this.store.getFileViews(id);
    let viewedFiles = 0;
    let unviewedFiles = 0;
    for (const f of diff?.files ?? []) {
      if (fileViewState(views.get(f.path), f.fileHash).viewed) viewedFiles++;
      else unviewedFiles++;
    }

    const head = rt.status?.head ?? row.detached_commit ?? null;

    return {
      id,
      repoId: row.repo_id,
      path: row.current_path,
      available: rt.entry !== null && worktreeExists(row.current_path),
      moved: row.path_confirmed === 0,
      pathConfirmationRequired: row.path_confirmed === 0,
      branch: rt.status?.branch ?? row.branch,
      detached: rt.status?.detached ?? false,
      head: head ? shortId(head, 8) : null,
      locked: rt.entry?.locked ?? false,
      prunable: rt.entry?.prunable ?? false,
      base: row.base_ref,
      baseResolved: rt.baseInfo?.baseOid !== null && rt.baseInfo?.baseOid !== undefined,
      mergeBase: rt.baseInfo?.mergeBase ? shortId(rt.baseInfo.mergeBase, 8) : null,
      ahead: rt.baseInfo?.ahead ?? null,
      behind: rt.baseInfo?.behind ?? null,
      dirtyStaged: rt.status?.staged ?? 0,
      dirtyUnstaged: rt.status?.unstaged ?? 0,
      dirtyUntracked: rt.status?.untracked ?? 0,
      binaryFiles: rt.status?.binary ?? 0,
      changedFiles: diff?.files.length ?? 0,
      viewedFiles,
      unviewedFiles,
      addedLines,
      deletedLines,
      diffHash: diff?.diffHash ?? null,
      lastRefresh: rt.coordinator.lastRefresh,
      sessionId: row.linked_session_id,
      sessionTitle: row.session_title,
      linkVerified: row.link_verified === 1,
      linkMode: row.link_verified === 1 ? row.link_mode : null,
      linkBlockedReason,
      relinkLocked,
      bridgeState: rt.coordinator.state,
      threadCounts: {
        draft: draft.length,
        submitted: submittedUnresolved.length,
        resolved: resolved.length,
        needsReview: needsReview.length,
      },
      readyForDraftPR,
      readyReason,
      errors: [...rt.coordinator.errors],
    };
  }

  private buildState(): DashboardState {
    const worktrees: WorktreeState[] = [];
    if (this.repoId !== null) {
      for (const row of this.store.listWorktrees(this.repoId)) {
        const ws = this.buildWorktreeState(row.id);
        if (ws) worktrees.push(ws);
      }
    }
    return {
      repo:
        this.repoValid && this.commonDir
          ? { commonDir: this.commonDir, lastPath: this.repoPath ?? '', valid: true, error: null }
          : { commonDir: '', lastPath: '', valid: false, error: this.repoError ?? 'Not a git repository' },
      worktrees,
      contract: this.contract ?? {
        status: 'unchecked',
        checkedAt: null,
        hermesReachable: false,
        authOk: false,
        capabilities: null,
        checks: [],
        gap: null,
        messageFlowsEnabled: false,
      },
      setup: this.setup,
      serverTime: now(),
      csrfToken: this.security.csrfToken,
    };
  }

  // ---- SSE ---------------------------------------------------------------------
  private publishState() {
    const payload = JSON.stringify({ type: 'state', state: this.buildState() });
    this.broadcast(payload);
  }

  private publishDiffHint(worktreeId: string) {
    this.broadcast(JSON.stringify({ type: 'diff', worktreeId }));
  }

  private publishOperation(op: OperationView) {
    this.broadcast(JSON.stringify({ type: 'op', op }));
  }

  private broadcast(payload: string) {
    const data = `data: ${payload}\n\n`;
    for (const c of this.sseClients) {
      try {
        c.enqueue(new TextEncoder().encode(data));
      } catch {
        this.sseClients.delete(c);
      }
    }
  }

  // ---- HTTP ----------------------------------------------------------------------
  async handle(req: Request): Promise<Response> {
    const url = new URL(req.url);
    const path = url.pathname;
    const method = req.method;

    if (method === 'GET' && !path.startsWith('/api/')) {
      // Static client assets: index.html and the bundled chunks at dist root.
      const rel = path === '/' ? 'index.html' : path.replace(/^\/+/, '');
      return this.serveFile(rel);
    }

    if (method === 'GET' && path === '/api/state') return this.json(this.buildState());
    if (method === 'GET' && path === '/api/setup') return this.json(this.setup);
    if (method === 'GET' && path === '/api/events') return this.sse();
    if (method === 'GET' && path === '/api/hermes/contract') {
      return this.json(this.contract ?? { status: 'unchecked' });
    }

    if (method === 'GET' && path === '/api/hermes/sessions') {
      return this.handleSessionSearch(url);
    }

    if (method === 'POST' && path === '/api/hermes/recheck') {
      const csrf = requireCsrf(this.security, req);
      if (!csrf.ok) return this.json({ error: csrf.reason }, 403);
      void this.runContractGate();
      return this.json({ ok: true });
    }

    // Worktree-scoped routes.
    const wtMatch = /^\/api\/worktrees\/([^/]+)(\/[^?]*)?$/.exec(path);
    if (wtMatch) {
      const id = decodeURIComponent(wtMatch[1]);
      const rest = wtMatch[2] ?? '';
      if (method === 'GET' && rest === '/diff') return this.getDiff(id);
      if (method === 'GET' && rest === '/threads') return this.getThreads(id);
      if (method === 'GET' && rest === '/ops') return this.getOps(id);
      if (method === 'GET' && rest === '/bases') return this.getBases(id);
      if (method === 'POST' && rest === '/base') return this.postBase(req, id);
      if (method === 'POST' && rest === '/link') return this.postLink(req, id);
      if (method === 'POST' && rest === '/unlink') return this.postUnlink(req, id);
      if (method === 'POST' && rest === '/confirm-path') return this.postConfirmPath(req, id);
      if (method === 'POST' && rest === '/threads') return this.postThread(req, id);
      if (method === 'POST' && rest === '/file-views') return this.postFileViews(req, id);
      if (method === 'POST' && rest === '/ask') return this.postAsk(req, id, null);
      if (method === 'POST' && rest === '/submit') return this.postSubmit(req, id);
    }

    const threadMatch = /^\/api\/threads\/([^/]+)(\/[^?]*)?$/.exec(path);
    if (threadMatch) {
      const id = decodeURIComponent(threadMatch[1]);
      const rest = threadMatch[2] ?? '';
      if (method === 'POST' && rest === '/replies') return this.postReply(req, id);
      if (method === 'POST' && rest === '/resolve') return this.postResolve(req, id);
      if (method === 'POST' && rest === '/reopen') return this.postReopen(req, id);
      if (method === 'POST' && rest === '/ask') return this.postAsk(req, id, id);
    }

    const opMatch = /^\/api\/ops\/([^/]+)(\/[^?]*)?$/.exec(path);
    if (opMatch) {
      const id = decodeURIComponent(opMatch[1]);
      const rest = opMatch[2] ?? '';
      if (method === 'GET' && rest === '') return this.json(this.store.getOperation(id) ?? { error: 'not found' }, this.store.getOperation(id) ? 200 : 404);
      if (method === 'POST' && rest === '/retry') return this.postRetry(req, id);
    }

    if (method === 'POST' && path === '/api/refresh') {
      const csrf = requireCsrf(this.security, req);
      if (!csrf.ok) return this.json({ error: csrf.reason }, 403);
      void this.rescanWorktrees(true);
      return this.json({ ok: true });
    }

    return this.json({ error: 'Not found' }, 404);
  }

  // ---- handlers ---------------------------------------------------------------
  private json(body: unknown, status = 200): Response {
    return new Response(JSON.stringify(body), {
      status,
      headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
    });
  }

  private serveFile(rel: string): Response {
    const safe = normalize(rel).replace(/^\/+/, '');
    const full = join(this.distDir, safe);
    if (!full.startsWith(this.distDir) || !existsSync(full) || !statSync(full).isFile()) {
      return this.json({ error: 'Not found' }, 404);
    }
    const types: Record<string, string> = {
      '.html': 'text/html; charset=utf-8',
      '.js': 'text/javascript; charset=utf-8',
      '.css': 'text/css; charset=utf-8',
      '.map': 'application/json',
      '.svg': 'image/svg+xml',
      '.png': 'image/png',
      '.ico': 'image/x-icon',
    };
    return new Response(readFileSync(full), {
      headers: { 'Content-Type': types[extname(full)] ?? 'application/octet-stream', 'Cache-Control': 'no-store' },
    });
  }

  private sse(): Response {
    let controller: ReadableStreamDefaultController<Uint8Array> | null = null;
    const stream = new ReadableStream<Uint8Array>({
      start: (c) => {
        controller = c;
        this.sseClients.add(c);
        c.enqueue(new TextEncoder().encode(`data: ${JSON.stringify({ type: 'state', state: this.buildState() })}\n\n`));
      },
      cancel: () => {
        if (controller) this.sseClients.delete(controller);
      },
    });
    return new Response(stream, {
      headers: {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
      },
    });
  }

  private requireWt(id: string): WtRuntime | null {
    return this.rts.get(id) ?? null;
  }

  private async getDiff(id: string): Promise<Response> {
    const rt = this.requireWt(id);
    if (!rt) return this.json({ error: 'Worktree not found' }, 404);
    const diff = rt.coordinator.diff;
    if (!diff) return this.json({ error: 'No diff computed yet (select a base)' }, 409);
    // Send a copy with review-progress view state filled in; never mutate
    // the coordinator's live snapshot.
    const files = applyFileViews(
      diff.files.map((f) => ({ ...f })),
      this.store.getFileViews(id),
    );
    return this.json({ ...diff, files });
  }

  private async getThreads(id: string): Promise<Response> {
    const rt = this.requireWt(id);
    if (!rt) return this.json({ error: 'Worktree not found' }, 404);
    return this.json(this.store.listThreads(id));
  }

  private async getOps(id: string): Promise<Response> {
    const rt = this.requireWt(id);
    if (!rt) return this.json({ error: 'Worktree not found' }, 404);
    return this.json(this.store.listOperations(id));
  }

  // Candidate base refs for the base picker: local branches + remote-tracking
  // branches, newest-committerdate first. Read-only; no remote fetch.
  private async getBases(id: string): Promise<Response> {
    const rt = this.requireWt(id);
    if (!rt) return this.json({ error: 'Worktree not found' }, 404);
    try {
      const r = await git(
        ['for-each-ref', '--sort=-committerdate', '--format=%(refname:short)', 'refs/heads', 'refs/remotes'],
        { cwd: rt.coordinator.path },
        this.logger,
      );
      const branches = r.stdout.split('\n').filter((b) => b.length > 0);
      const row = this.store.getWorktree(id);
      return this.json({ branches, current: row?.base_ref ?? null });
    } catch (e) {
      return this.json({ error: String(e), branches: [], current: null });
    }
  }

  private async postBase(req: Request, id: string): Promise<Response> {
    const csrf = requireCsrf(this.security, req);
    if (!csrf.ok) return this.json({ error: csrf.reason }, 403);
    const rt = this.requireWt(id);
    if (!rt) return this.json({ error: 'Worktree not found' }, 404);
    const body = (await req.json().catch(() => null)) as { base?: unknown } | null;
    const base = typeof body?.base === 'string' ? body.base.trim() : '';
    if (!validBaseRef(base)) return this.json({ error: 'Invalid base ref' }, 400);
    const bi = await resolveBase(rt.coordinator.path, base, this.logger);
    if (!bi.baseOid) return this.json({ error: `Base ref "${base}" does not resolve` }, 400);
    this.store.setBase(id, base);
    const row = this.store.getWorktree(id);
    if (row) {
      rt.baseInfo = bi;
      rt.coordinator.requestRefresh();
    }
    return this.json({ ok: true, base, baseOid: bi.baseOid, mergeBase: bi.mergeBase });
  }

  private async postLink(req: Request, id: string): Promise<Response> {
    const csrf = requireCsrf(this.security, req);
    if (!csrf.ok) return this.json({ error: csrf.reason }, 403);
    const rt = this.requireWt(id);
    if (!rt) return this.json({ error: 'Worktree not found' }, 404);
    const row = this.store.getWorktree(id);
    if (!row) return this.json({ error: 'Worktree not found' }, 404);
    if (row.path_confirmed === 0) {
      return this.json({ error: 'Worktree path changed; confirm the path first' }, 409);
    }
    const body = (await req.json().catch(() => null)) as { session_id?: unknown; confirm?: unknown } | null;
    const sessionId = typeof body?.session_id === 'string' ? body.session_id.trim() : '';
    if (!sessionId) return this.json({ error: 'session_id required' }, 400);
    // Explicit per-link override: the user declares the mapping when the API
    // cannot prove the workspace. Must be an explicit `confirm: true`.
    const userConfirmed = body?.confirm === true;
    if (!this.hermes) return this.json({ error: 'Hermes API server unavailable (no key or unreachable)' }, 409);
    if (this.relinkLocked.has(id)) {
      return this.json({ error: 'Relinking is locked while a turn is in flight' }, 409);
    }

    // One session cannot link to two worktrees.
    const owner = this.store.sessionOwner(sessionId);
    if (owner && owner !== id) {
      return this.json({ error: 'This session is already linked to another worktree' }, 409);
    }

    // Workspace verification: the session must prove this worktree.
    let summary: HermesSessionSummary | null = null;
    try {
      summary = await this.hermes.getSession(sessionId);
    } catch (e) {
      if (e instanceof HermesHttpError && e.status === 404) {
        return this.json({ error: 'Session not found on the Hermes side' }, 404);
      }
      return this.json({ error: `Cannot reach Hermes: ${String(e)}` }, 502);
    }
    if (!summary) return this.json({ error: 'Session not found on the Hermes side' }, 404);

    let mode: 'api' | 'user' = 'api';
    const verified =
      summary.hasWorkspaceProof && sessionWorkspaceMatches(summary.workspace, row.current_path);
    if (!verified) {
      if (!userConfirmed) {
        return this.json(
          {
            error: summary.hasWorkspaceProof
              ? `Session workspace (${summary.workspace}) does not match this worktree (${row.current_path}); pass confirm:true to override`
              : 'Session record has no workspace proof; pass confirm:true to link it as user-confirmed',
            gap: 'workspace_proof',
          },
          409,
        );
      }
      // Explicit user declaration (v1 override). The UI must require an
      // explicit opt-in checkbox; the mapping is stored as unverified-by-API.
      mode = 'user';
      this.logger.warn(`[security] user-confirmed link: worktree=${id.slice(0, 8)} session=${sessionId} (no API workspace proof)`);
    }
    this.store.linkSession(id, sessionId, summary.title, true, mode);
    this.publishState();
    return this.json({ ok: true, verified: true, mode });
  }

  private async postUnlink(req: Request, id: string): Promise<Response> {
    const csrf = requireCsrf(this.security, req);
    if (!csrf.ok) return this.json({ error: csrf.reason }, 403);
    const rt = this.requireWt(id);
    if (!rt) return this.json({ error: 'Worktree not found' }, 404);
    if (this.relinkLocked.has(id)) {
      return this.json({ error: 'Relinking is locked while a turn is in flight' }, 409);
    }
    this.store.unlinkSession(id);
    this.publishState();
    return this.json({ ok: true });
  }

  private async postConfirmPath(req: Request, id: string): Promise<Response> {
    const csrf = requireCsrf(this.security, req);
    if (!csrf.ok) return this.json({ error: csrf.reason }, 403);
    const rt = this.requireWt(id);
    if (!rt) return this.json({ error: 'Worktree not found' }, 404);
    const row = this.store.getWorktree(id);
    if (!row) return this.json({ error: 'Worktree not found' }, 404);
    const body = (await req.json().catch(() => null)) as { path?: unknown } | null;
    const claimed = typeof body?.path === 'string' ? body.path : '';
    if (!claimed || containedPath(claimed, '.') === null) {
      return this.json({ error: 'path required' }, 400);
    }
    const identity = await resolveIdentity(claimed, this.logger);
    if (!identity || identity.id !== id) {
      return this.json({ error: 'Claimed path is not this worktree' }, 409);
    }
    this.store.setPath(id, claimed, true);
    rt.coordinator.path = claimed;
    this.store.setLinkVerified(id, false); // re-verify after move
    if (row.linked_session_id) void this.verifyLink(id, row.linked_session_id);
    rt.coordinator.requestRefresh();
    this.publishState();
    return this.json({ ok: true });
  }

  private async postThread(req: Request, id: string): Promise<Response> {
    const csrf = requireCsrf(this.security, req);
    if (!csrf.ok) return this.json({ error: csrf.reason }, 403);
    const rt = this.requireWt(id);
    if (!rt) return this.json({ error: 'Worktree not found' }, 404);
    const body = (await req.json().catch(() => null)) as {
      file?: unknown;
      side?: unknown;
      line?: unknown;
      endLine?: unknown;
      text?: unknown;
    } | null;
    const file = typeof body?.file === 'string' ? body.file : '';
    const side = body?.side === 'old' ? 'old' : body?.side === 'new' ? 'new' : null;
    const line = typeof body?.line === 'number' ? body.line : null;
    const endLine = typeof body?.endLine === 'number' ? body.endLine : null;
    const text = typeof body?.text === 'string' ? body.text.trim() : '';
    if (!file || !side || !line || !text) return this.json({ error: 'file, side, line, text required' }, 400);
    if (text.length > 8000) return this.json({ error: 'Comment too long (8000 max)' }, 400);

    const diff = rt.coordinator.diff;
    if (!diff) return this.json({ error: 'No diff available' }, 409);
    const df = diff.files.find((f) => f.path === file);
    if (!df) return this.json({ error: 'File not in current diff' }, 400);
    const hunk = df.hunks.find((h) => (side === 'old' ? line >= h.oldStart && line < h.oldStart + h.oldLines : line >= h.newStart && line < h.newStart + h.newLines));
    if (!hunk) return this.json({ error: 'Line not in any hunk' }, 400);

    // Selected lines + exact context for anchoring. A range must stay on one
    // side and inside one hunk; the endpoints may arrive in any order.
    const sel = resolveThreadSelection(hunk.lines, side, line, endLine);
    if (!sel) return this.json({ error: 'Selection must be within one hunk on the same side' }, 400);
    const before = hunk.lines.slice(Math.max(0, sel.idxStart - 3), sel.idxStart).map((l) => l.content);
    const after = hunk.lines.slice(sel.idxEnd + 1, sel.idxEnd + 4).map((l) => l.content);
    const anchorLine = side === 'old' ? hunk.lines[sel.idxStart].oldLine! : hunk.lines[sel.idxStart].newLine!;

    const t: ReviewThread = {
      id: crypto.randomUUID(),
      worktreeId: id,
      filePath: df.path,
      anchorFilePath: df.oldPath ?? df.path,
      side,
      originalLine: anchorLine,
      currentLine: anchorLine,
      endLine: sel.end === anchorLine ? null : sel.end,
      hunkHeader: hunk.header,
      hunkHash: hunk.hash,
      contextBefore: before,
      contextAfter: after,
      selectedLines: sel.selected,
      diffHash: diff.diffHash,
      fileHash: df.fileHash,
      state: 'draft',
      needsReview: false,
      resolved: false,
      anchorNote: null,
      createdAt: now(),
      updatedAt: now(),
      messages: [],
      opId: null,
    };
    const saved = this.store.insertThread(t);
    this.store.addThreadMessage(saved.id, 'user', text);
    this.publishState();
    return this.json(this.store.getThread(saved.id));
  }

  private async postReply(req: Request, id: string): Promise<Response> {
    const csrf = requireCsrf(this.security, req);
    if (!csrf.ok) return this.json({ error: csrf.reason }, 403);
    const body = (await req.json().catch(() => null)) as { text?: unknown } | null;
    const text = typeof body?.text === 'string' ? body.text.trim() : '';
    if (!text) return this.json({ error: 'text required' }, 400);
    const t = this.store.getThread(id);
    if (!t) return this.json({ error: 'Thread not found' }, 404);
    if (t.resolved) return this.json({ error: 'Thread is resolved' }, 409);
    this.store.addThreadMessage(id, 'user', text);
    this.publishState();
    return this.json(this.store.getThread(id));
  }

  // Mark/unmark a single diff file as viewed. The stored value is the file's
  // current diff content hash; new updates change it and reopen the file.
  private async postFileViews(req: Request, id: string): Promise<Response> {
    const csrf = requireCsrf(this.security, req);
    if (!csrf.ok) return this.json({ error: csrf.reason }, 403);
    const rt = this.requireWt(id);
    if (!rt) return this.json({ error: 'Worktree not found' }, 404);
    const body = (await req.json().catch(() => null)) as { file?: unknown; viewed?: unknown } | null;
    const file = typeof body?.file === 'string' ? body.file : '';
    if (!file) return this.json({ error: 'file required' }, 400);
    const viewed = body?.viewed === true;
    const views = this.store.getFileViews(id);
    if (viewed) {
      const diff = rt.coordinator.diff;
      if (!diff) return this.json({ error: 'No diff computed yet (select a base)' }, 409);
      const df = diff.files.find((f) => f.path === file);
      if (!df) return this.json({ error: 'File not in current diff' }, 400);
      views.set(file, df.fileHash);
    } else {
      views.delete(file);
    }
    this.store.setFileViews(id, views);
    this.publishState();
    return this.json({ ok: true, viewed });
  }

  private async postResolve(req: Request, id: string): Promise<Response> {
    const csrf = requireCsrf(this.security, req);
    if (!csrf.ok) return this.json({ error: csrf.reason }, 403);
    const t = this.store.getThread(id);
    if (!t) return this.json({ error: 'Thread not found' }, 404);
    this.store.updateThread(id, { resolved: true });
    this.publishState();
    return this.json(this.store.getThread(id));
  }

  private async postReopen(req: Request, id: string): Promise<Response> {
    const csrf = requireCsrf(this.security, req);
    if (!csrf.ok) return this.json({ error: csrf.reason }, 403);
    const t = this.store.getThread(id);
    if (!t) return this.json({ error: 'Thread not found' }, 404);
    this.store.updateThread(id, { resolved: false });
    this.publishState();
    return this.json(this.store.getThread(id));
  }

  private async postAsk(req: Request, id: string, threadIdOrNull: string | null): Promise<Response> {
    const csrf = requireCsrf(this.security, req);
    if (!csrf.ok) return this.json({ error: csrf.reason }, 403);
    if (!this.hermes) return this.json({ error: 'Hermes API server unavailable' }, 409);
    const body = (await req.json().catch(() => null)) as { question?: unknown } | null;
    const question = typeof body?.question === 'string' ? body.question.trim() : '';
    if (!question) return this.json({ error: 'question required' }, 400);
    try {
      const op = await askClarification(
        {
          store: this.store,
          hermes: this.hermes,
          logger: this.logger,
          sessionBusy: (s) => this.sessionBusy.has(s),
          setSessionBusy: (s, b) => (b ? this.sessionBusy.add(s) : this.sessionBusy.delete(s)),
          relinkLocked: (w) => this.relinkLocked.has(w),
          setRelinkLocked: (w, b) => (b ? this.relinkLocked.add(w) : this.relinkLocked.delete(w)),
          getWorktreePath: (w) => this.rts.get(w)?.coordinator.path ?? null,
          getDiff: (w) => this.rts.get(w)?.coordinator.diff ?? null,
          onOperationUpdate: (o) => this.publishOperation(o),
          onTurnComplete: (w) => this.rts.get(w)?.coordinator.requestRefresh(),
          contractEnabled: () => this.flowsAllowed(),
        },
        threadIdOrNull ? this.store.getThread(threadIdOrNull)?.worktreeId ?? id : id,
        threadIdOrNull,
        question,
      );
      return this.json(op);
    } catch (e) {
      return this.flowError(e);
    }
  }

  private async postSubmit(req: Request, id: string): Promise<Response> {
    const csrf = requireCsrf(this.security, req);
    if (!csrf.ok) return this.json({ error: csrf.reason }, 403);
    if (!this.hermes) return this.json({ error: 'Hermes API server unavailable' }, 409);
    try {
      const op = await submitReview(
        {
          store: this.store,
          hermes: this.hermes,
          logger: this.logger,
          sessionBusy: (s) => this.sessionBusy.has(s),
          setSessionBusy: (s, b) => (b ? this.sessionBusy.add(s) : this.sessionBusy.delete(s)),
          relinkLocked: (w) => this.relinkLocked.has(w),
          setRelinkLocked: (w, b) => (b ? this.relinkLocked.add(w) : this.relinkLocked.delete(w)),
          getWorktreePath: (w) => this.rts.get(w)?.coordinator.path ?? null,
          getDiff: (w) => this.rts.get(w)?.coordinator.diff ?? null,
          onOperationUpdate: (o) => this.publishOperation(o),
          onTurnComplete: (w) => this.rts.get(w)?.coordinator.requestRefresh(),
          contractEnabled: () => this.flowsAllowed(),
        },
        id,
      );
      this.publishState();
      return this.json(op);
    } catch (e) {
      return this.flowError(e);
    }
  }

  private async postRetry(req: Request, id: string): Promise<Response> {
    const csrf = requireCsrf(this.security, req);
    if (!csrf.ok) return this.json({ error: csrf.reason }, 403);
    try {
      const op = retryOperation(
        {
          store: this.store,
          hermes: this.hermes!,
          logger: this.logger,
          sessionBusy: (s) => this.sessionBusy.has(s),
          setSessionBusy: (s, b) => (b ? this.sessionBusy.add(s) : this.sessionBusy.delete(s)),
          relinkLocked: (w) => this.relinkLocked.has(w),
          setRelinkLocked: (w, b) => (b ? this.relinkLocked.add(w) : this.relinkLocked.delete(w)),
          getWorktreePath: (w) => this.rts.get(w)?.coordinator.path ?? null,
          getDiff: (w) => this.rts.get(w)?.coordinator.diff ?? null,
          onOperationUpdate: (o) => this.publishOperation(o),
          onTurnComplete: (w) => this.rts.get(w)?.coordinator.requestRefresh(),
          contractEnabled: () => this.flowsAllowed(),
        },
        id,
      );
      return this.json(op);
    } catch (e) {
      return this.flowError(e);
    }
  }

  private flowError(e: unknown): Response {
    if (e instanceof FlowError) {
      return this.json({ error: e.message, code: e.code }, e.status ?? 400);
    }
    this.logger.error(`flow error: ${String(e)}`);
    return this.json({ error: String(e) }, 500);
  }

  private async handleSessionSearch(url: URL): Promise<Response> {
    if (!this.hermes) return this.json({ error: 'Hermes unavailable', sessions: [] }, 200);
    const q = (url.searchParams.get('q') ?? '').trim().toLowerCase();
    const limit = Math.min(Number(url.searchParams.get('limit') ?? '200') || 200, 500);
    try {
      const all: HermesSessionSummary[] = [];
      for (let offset = 0; offset < 500 && all.length < 300; offset += 100) {
        const page = (await this.hermes.listSessions(100, offset)) ?? [];
        all.push(...page);
        if (page.length < 100) break;
      }
      const filtered = q
        ? all.filter(
            (s) =>
              s.id.toLowerCase().includes(q) ||
              (s.title ?? '').toLowerCase().includes(q) ||
              (s.workspace ?? '').toLowerCase().includes(q),
          )
        : all;
      return this.json({ sessions: filtered.slice(0, limit) });
    } catch (e) {
      return this.json({ error: String(e), sessions: [] }, 200);
    }
  }
}
