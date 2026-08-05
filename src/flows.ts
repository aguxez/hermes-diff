// Phase 3 + Phase 4 flows: Ask Hermes (clarification) and Submit review.
// One bridge-owned turn per linked session. Markers for delivery proof.
// Reconciliation on connection loss. Never resend automatically.

import { Store } from './db';
import { HermesClient, HermesHttpError, HermesNetworkError } from './hermes/client';
import { Logger, uuid, now } from './util';
import type {
  ReviewThread,
  OperationView,
  HermesTurnEvent,
  DiffSnapshot,
} from './shared';

export interface FlowDeps {
  store: Store;
  hermes: HermesClient;
  logger: Logger;
  sessionBusy: (sessionId: string) => boolean;
  setSessionBusy: (sessionId: string, busy: boolean) => void;
  relinkLocked: (worktreeId: string) => boolean;
  setRelinkLocked: (worktreeId: string, locked: boolean) => void;
  getWorktreePath: (worktreeId: string) => string | null;
  getDiff: (worktreeId: string) => DiffSnapshot | null;
  onOperationUpdate: (op: OperationView) => void;
  onTurnComplete: (worktreeId: string) => void;
  contractEnabled: () => boolean;
}

export class FlowError extends Error {
  constructor(
    message: string,
    public readonly code?: string,
    public readonly status?: number,
  ) {
    super(message);
  }
}

function threadContext(t: ReviewThread): Record<string, unknown> {
  return {
    threadId: t.id,
    filePath: t.filePath,
    side: t.side,
    line: t.currentLine ?? t.originalLine,
    hunkHeader: t.hunkHeader,
    selectedLines: t.selectedLines,
    contextBefore: t.contextBefore,
    contextAfter: t.contextAfter,
    state: t.state,
    resolved: t.resolved,
    needsReview: t.needsReview,
  };
}

function buildContext(
  deps: FlowDeps,
  worktreeId: string,
  thread: ReviewThread | null,
): Record<string, unknown> {
  const diff = deps.getDiff(worktreeId);
  const path = deps.getWorktreePath(worktreeId) ?? 'unknown';
  return {
    reviewContext: {
      bridge: 'hermes-review',
      repository: diff ? diff.mergeBase : null,
      worktree: { id: worktreeId, path },
      diff: diff
        ? {
            base: diff.base,
            mergeBase: diff.mergeBase,
            head: diff.head,
            diffHash: diff.diffHash,
          }
        : null,
      thread: thread ? threadContext(thread) : null,
    },
  };
}

export async function askClarification(
  deps: FlowDeps,
  worktreeId: string,
  threadId: string | null,
  question: string,
): Promise<OperationView> {
  const store = deps.store;
  const wt = store.getWorktree(worktreeId);
  if (!wt) throw new FlowError('Worktree not found', 'not_found', 404);
  if (!wt.linked_session_id) throw new FlowError('No session linked to this worktree', 'not_linked', 409);
  if (!wt.link_verified) throw new FlowError('Linked session workspace not verified', 'link_unverified', 409);
  if (!deps.contractEnabled()) throw new FlowError('Hermes message flows are blocked by the contract gate', 'contract_blocked', 409);
  if (deps.sessionBusy(wt.linked_session_id)) {
    throw new FlowError('A bridge turn is already in flight for this session', 'session_busy', 409);
  }
  if (threadId) {
    const thread = store.getThread(threadId);
    if (!thread || thread.worktreeId !== worktreeId) {
      throw new FlowError('Thread not found in this worktree', 'not_found', 404);
    }
  }
  if (!question.trim()) throw new FlowError('Question is empty', 'bad_request', 400);

  const marker = `local-review-question:${uuid()}`;
  const payload = {
    marker,
    ...buildContext(deps, worktreeId, threadId ? store.getThread(threadId) : null),
    question,
  };
  const op = store.insertOperation({
    id: marker,
    worktreeId,
    threadId,
    kind: 'clarify',
    sessionId: wt.linked_session_id,
    payload,
    state: 'sending',
  });
  deps.setSessionBusy(wt.linked_session_id, true);
  deps.onOperationUpdate(op);

  try {
    await sendTurn(deps, op, wt.linked_session_id, payload);
  } catch (e) {
    deps.setSessionBusy(wt.linked_session_id, false);
    if (e instanceof FlowError) throw e;
    throw e;
  }
  return store.getOperation(op.id)!;
}

export async function submitReview(deps: FlowDeps, worktreeId: string): Promise<OperationView> {
  const store = deps.store;
  const wt = store.getWorktree(worktreeId);
  if (!wt) throw new FlowError('Worktree not found', 'not_found', 404);
  if (!wt.linked_session_id) throw new FlowError('No session linked to this worktree', 'not_linked', 409);
  if (!wt.link_verified) throw new FlowError('Linked session workspace not verified', 'link_unverified', 409);
  if (!deps.contractEnabled()) throw new FlowError('Hermes message flows are blocked by the contract gate', 'contract_blocked', 409);
  if (deps.sessionBusy(wt.linked_session_id)) {
    throw new FlowError('A bridge turn is already in flight for this session', 'session_busy', 409);
  }
  if (deps.relinkLocked(worktreeId)) {
    throw new FlowError('Relinking is locked while a review is in flight', 'relink_locked', 409);
  }

  const threads = store.listThreads(worktreeId);
  const drafts = threads.filter((t) => t.state === 'draft' && !t.resolved);
  if (drafts.length === 0) {
    throw new FlowError('No eligible draft threads to submit', 'no_threads', 409);
  }
  const stale = drafts.filter((t) => t.needsReview);
  if (stale.length > 0) {
    throw new FlowError(
      `Submission blocked: ${stale.length} draft thread(s) need review (${stale.map((t) => t.filePath + ':' + (t.currentLine ?? t.originalLine)).join(', ')})`,
      'stale_threads',
      409,
    );
  }
  const eligible = drafts;

  const diff = deps.getDiff(worktreeId);
  if (!diff) throw new FlowError('No diff snapshot available for this worktree', 'no_diff', 409);

  const marker = `local-review-batch:${uuid()}`;
  const batch = {
    marker,
    ...buildContext(deps, worktreeId, null),
    reviewBatch: {
      threads: eligible.map((t) => ({
        id: t.id,
        file: t.filePath,
        side: t.side,
        line: t.currentLine ?? t.originalLine,
        hunkHeader: t.hunkHeader,
        hunkHash: t.hunkHash,
        comment: t.messages.find((m) => m.role === 'user')?.body ?? '',
        replies: t.messages.filter((m) => m.role === 'user').slice(1).map((m) => m.body),
        context: { before: t.contextBefore, after: t.contextAfter, selected: t.selectedLines },
      })),
    },
  };

  // Capture destination BEFORE sending; immutable from here.
  const capturedSession = wt.linked_session_id;
  const op = store.insertOperation({
    id: marker,
    worktreeId,
    threadId: null,
    kind: 'submit',
    sessionId: capturedSession,
    payload: batch,
    state: 'sending',
  });
  deps.setSessionBusy(capturedSession, true);
  deps.setRelinkLocked(worktreeId, true);
  deps.onOperationUpdate(op);

  try {
    await sendTurn(deps, op, capturedSession, batch);
  } catch (e) {
    deps.setSessionBusy(capturedSession, false);
    deps.setRelinkLocked(worktreeId, false);
    if (e instanceof FlowError) throw e;
    throw e;
  }
  return store.getOperation(op.id)!;
}

// Shared send path: SSE stream → complete / not_sent / error / uncertain.
async function sendTurn(
  deps: FlowDeps,
  op: OperationView,
  sessionId: string,
  payload: unknown,
): Promise<void> {
  const store = deps.store;
  const text = JSON.stringify(payload, null, 0);
  const controller = new AbortController();

  const onEvent = (e: HermesTurnEvent) => {
    if (e.type === 'tool') {
      deps.logger.debug(`[op ${op.id}] tool: ${e.tool}`);
    }
  };

  store.updateOperation(op.id, { state: 'streaming' });
  deps.onOperationUpdate(store.getOperation(op.id)!);

  try {
    const result = await deps.hermes.chatStream(sessionId, text, {
      signal: controller.signal,
      onEvent,
    });
    if (result.finalText) {
      store.updateOperation(op.id, { state: 'complete', delivered: 'confirmed', replyText: result.finalText });
    } else {
      store.updateOperation(op.id, { state: 'complete', delivered: 'confirmed' });
    }
    finalizeSuccess(deps, op, store.getOperation(op.id)!);
  } catch (e) {
    if (e instanceof HermesHttpError) {
      // A clear HTTP response means the gateway rejected the request:
      // this is "not sent", never "uncertain".
      store.updateOperation(op.id, {
        state: e.status >= 500 ? 'error' : 'not_sent',
        statusCode: e.status,
        error: httpErrorText(e.status),
      });
      deps.onOperationUpdate(store.getOperation(op.id)!);
      throw new FlowError(httpErrorText(e.status), 'http', e.status);
    }
    if (e instanceof HermesNetworkError) {
      // Connection lost before/during streaming: delivery is unknown.
      store.updateOperation(op.id, { state: 'uncertain' });
      deps.onOperationUpdate(store.getOperation(op.id)!);
      void reconcile(deps, op, sessionId); // fire and forget
      throw new FlowError('Connection lost; delivery not confirmed', 'uncertain');
    }
    store.updateOperation(op.id, { state: 'error', error: String(e) });
    deps.onOperationUpdate(store.getOperation(op.id)!);
    throw new FlowError(String(e), 'error');
  }
}

function finalizeSuccess(deps: FlowDeps, op: OperationView, updated: OperationView) {
  const store = deps.store;
  if (op.kind === 'submit') {
    const payload = store.getOperationPayload(op.id) as { reviewBatch?: { threads: { id: string }[] } } | null;
    const batch = payload?.reviewBatch;
    if (batch) {
      for (const t of batch.threads) {
        store.updateThread(t.id, { state: 'submitted', opId: op.id });
      }
    }
    deps.setRelinkLocked(op.worktreeId, false);
  }
  deps.setSessionBusy(op.sessionId, false);
  deps.onOperationUpdate(updated);
  // Hermes may have changed the worktree: refresh the diff.
  deps.onTurnComplete(op.worktreeId);
}

// Marker reconciliation: after connection loss, ask Hermes for the session
// message history and search for the exact question/batch marker.
export async function reconcile(deps: FlowDeps, op: OperationView, sessionId: string) {
  const store = deps.store;
  store.updateOperation(op.id, { state: 'reconciling' });
  deps.onOperationUpdate(store.getOperation(op.id)!);
  try {
    const messages = await deps.hermes.getMessages(sessionId);
    if (messages === null) {
      store.updateOperation(op.id, { state: 'uncertain', delivered: 'unconfirmed' });
      deps.onOperationUpdate(store.getOperation(op.id)!);
      return;
    }
    const marker = op.id; // operation id IS the marker
    const found = findMarkerInMessages(messages, marker);
    if (found) {
      const reply = findHermesReplyAfter(messages, found.index);
      store.updateOperation(op.id, {
        state: 'complete',
        delivered: 'confirmed',
        ...(reply ? { replyText: reply } : {}),
      });
      deps.setSessionBusy(op.sessionId, false);
      if (op.kind === 'submit') {
        const payload = store.getOperationPayload(op.id) as { reviewBatch?: { threads: { id: string }[] } } | null;
        const batch = payload?.reviewBatch;
        if (batch) for (const t of batch.threads) store.updateThread(t.id, { state: 'submitted', opId: op.id });
        deps.setRelinkLocked(op.worktreeId, false);
      }
      deps.onOperationUpdate(store.getOperation(op.id)!);
      deps.onTurnComplete(op.worktreeId);
    } else {
      store.updateOperation(op.id, { state: 'uncertain', delivered: 'unconfirmed' });
      deps.onOperationUpdate(store.getOperation(op.id)!);
    }
  } catch (e) {
    store.updateOperation(op.id, { state: 'uncertain', delivered: 'unconfirmed', error: String(e) });
    deps.onOperationUpdate(store.getOperation(op.id)!);
  }
}

interface MarkerHit {
  index: number;
}

export function findMarkerInMessages(messages: unknown[], marker: string): MarkerHit | null {
  for (let i = 0; i < messages.length; i++) {
    const text = messageText(messages[i]);
    if (text.includes(marker)) return { index: i };
  }
  return null;
}

export function findHermesReplyAfter(messages: unknown[], afterIndex: number): string | null {
  for (let i = afterIndex + 1; i < messages.length; i++) {
    const m = messages[i];
    if (!m || typeof m !== 'object') continue;
    const role = (m as Record<string, unknown>).role;
    if (role === 'assistant' || role === 'agent' || role === 'hermes') {
      const text = messageText(m);
      if (text && text.length > 0) return text;
    }
    // stop scanning at the next user message
    if (role === 'user' && i > afterIndex + 1) return null;
  }
  return null;
}

function messageText(m: unknown): string {
  if (!m || typeof m !== 'object') return '';
  const o = m as Record<string, unknown>;
  const content = o.content ?? o.text ?? o.message;
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (part && typeof part === 'object') {
          const p = part as Record<string, unknown>;
          return typeof p.text === 'string' ? p.text : '';
        }
        return String(part);
      })
      .join('');
  }
  if (content && typeof content === 'object') {
    const c = content as Record<string, unknown>;
    if (typeof c.text === 'string') return c.text;
  }
  return '';
}

export function httpErrorText(status: number): string {
  switch (status) {
    case 401:
      return '401 Unauthorized — the API server rejected the bearer key';
    case 404:
      return '404 — the linked session no longer exists on the Hermes side';
    case 409:
      return '409 — the session is busy with another turn';
    case 429:
      return '429 — rate limited; wait and try again';
    default:
      return `HTTP ${status} — the gateway rejected the request`;
  }
}

export function retryOperation(deps: FlowDeps, opId: string): OperationView {
  const store = deps.store;
  const op = store.getOperation(opId);
  if (!op) throw new FlowError('Operation not found', 'not_found', 404);
  if (op.state !== 'uncertain' && op.state !== 'error' && op.state !== 'not_sent') {
    throw new FlowError(`Operation is ${op.state}; only uncertain/error/not_sent operations can be retried`, 'bad_state', 409);
  }
  const wt = store.getWorktree(op.worktreeId);
  if (!wt) throw new FlowError('Worktree not found', 'not_found', 404);
  if (deps.sessionBusy(op.sessionId)) throw new FlowError('Session busy', 'session_busy', 409);
  if (op.kind === 'submit' && deps.relinkLocked(op.worktreeId)) {
    throw new FlowError('Relink locked', 'relink_locked', 409);
  }
  deps.setSessionBusy(op.sessionId, true);
  if (op.kind === 'submit') deps.setRelinkLocked(op.worktreeId, true);
  store.updateOperation(op.id, { state: 'sending', error: null, delivered: 'unknown' });
  deps.onOperationUpdate(op);
  // Re-send the SAME payload with the SAME marker.
  const payload = store.getOperationPayload(op.id);
  if (payload === null) {
    deps.setSessionBusy(op.sessionId, false);
    if (op.kind === 'submit') deps.setRelinkLocked(op.worktreeId, false);
    throw new FlowError('Operation payload missing', 'bad_state', 409);
  }
  void sendTurn(deps, op, op.sessionId, payload);
  return store.getOperation(op.id)!;
}
