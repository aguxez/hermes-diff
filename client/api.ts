// Same-origin API helper. The server injects the per-launch CSRF token into
// the dashboard state; every mutating call sends it as X-CSRF-Token.

import type { DashboardState, DiffSnapshot, ReviewThread, OperationView, HermesSessionSummary } from '../src/shared';

let csrfToken: string | null = null;

export function setCsrf(t: string | null) {
  csrfToken = t;
}

export class ApiError extends Error {
  constructor(
    message: string,
    public readonly status: number,
    public readonly code?: string,
  ) {
    super(message);
  }
}

async function request<T>(method: string, path: string, body?: unknown): Promise<T> {
  const headers: Record<string, string> = { Accept: 'application/json' };
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  if (method !== 'GET' && csrfToken) headers['X-CSRF-Token'] = csrfToken;
  const res = await fetch(path, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const json = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (!res.ok) {
    throw new ApiError(
      (json.error as string) ?? `HTTP ${res.status}`,
      res.status,
      json.code as string | undefined,
    );
  }
  return json as T;
}

export const api = {
  state: () => request<DashboardState>('GET', '/api/state'),
  refresh: () => request<{ ok: boolean }>('POST', '/api/refresh'),
  recheckContract: () => request<{ ok: boolean }>('POST', '/api/hermes/recheck'),
  diff: (wtId: string) => request<DiffSnapshot>(`GET`, `/api/worktrees/${encodeURIComponent(wtId)}/diff`),
  threads: (wtId: string) => request<ReviewThread[]>(`GET`, `/api/worktrees/${encodeURIComponent(wtId)}/threads`),
  ops: (wtId: string) => request<OperationView[]>(`GET`, `/api/worktrees/${encodeURIComponent(wtId)}/ops`),
  setBase: (wtId: string, base: string) => request<{ ok: boolean }>('POST', `/api/worktrees/${encodeURIComponent(wtId)}/base`, { base }),
  bases: (wtId: string) =>
    request<{ branches: string[]; current: string | null }>('GET', `/api/worktrees/${encodeURIComponent(wtId)}/bases`),
  link: (wtId: string, sessionId: string, confirm = false) =>
    request<{ ok: boolean; verified: boolean; mode?: 'api' | 'user' }>('POST', `/api/worktrees/${encodeURIComponent(wtId)}/link`, { session_id: sessionId, confirm }),
  unlink: (wtId: string) => request<{ ok: boolean }>('POST', `/api/worktrees/${encodeURIComponent(wtId)}/unlink`),
  confirmPath: (wtId: string, path: string) => request<{ ok: boolean }>('POST', `/api/worktrees/${encodeURIComponent(wtId)}/confirm-path`, { path }),
  setFileViewed: (wtId: string, file: string, viewed: boolean) =>
    request<{ ok: boolean; viewed: boolean }>('POST', `/api/worktrees/${encodeURIComponent(wtId)}/file-views`, { file, viewed }),
  addThread: (wtId: string, body: { file: string; side: 'old' | 'new'; line: number; endLine?: number; text: string }) =>
    request<ReviewThread>('POST', `/api/worktrees/${encodeURIComponent(wtId)}/threads`, body),
  reply: (threadId: string, text: string) => request<ReviewThread>('POST', `/api/threads/${encodeURIComponent(threadId)}/replies`, { text }),
  resolve: (threadId: string) => request<ReviewThread>('POST', `/api/threads/${encodeURIComponent(threadId)}/resolve`),
  reopen: (threadId: string) => request<ReviewThread>('POST', `/api/threads/${encodeURIComponent(threadId)}/reopen`),
  askThread: (threadId: string, question: string) => request<OperationView>('POST', `/api/threads/${encodeURIComponent(threadId)}/ask`, { question }),
  askWorktree: (wtId: string, question: string) => request<OperationView>('POST', `/api/worktrees/${encodeURIComponent(wtId)}/ask`, { question }),
  submit: (wtId: string) => request<OperationView>('POST', `/api/worktrees/${encodeURIComponent(wtId)}/submit`),
  retry: (opId: string) => request<OperationView>('POST', `/api/ops/${encodeURIComponent(opId)}/retry`),
  hermesSessions: (q: string) =>
    request<{ sessions: HermesSessionSummary[]; error?: string }>(`GET`, `/api/hermes/sessions?q=${encodeURIComponent(q)}`),
};
