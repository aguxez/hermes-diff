// Hermes API client. Loopback-only (validated in config). Bearer auth.
// The key never leaves this process. SSE parsed as a ReadableStream with
// AbortController support.

import { Logger, isPlainObject, pickString, firstString } from '../util';
import type { HermesSessionSummary, HermesTurnEvent } from '../shared';

export class HermesHttpError extends Error {
  constructor(
    public readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

export class HermesNetworkError extends Error {
  constructor(public readonly cause: unknown) {
    super(`Hermes network error: ${String(cause)}`);
  }
}

export interface Capabilities {
  object?: string;
  platform?: string;
  model?: string;
  auth?: { type?: string; required?: boolean };
  features?: Record<string, unknown>;
  endpoints?: Record<string, unknown>;
  raw: Record<string, unknown>;
}

interface RawSession {
  id?: unknown;
  title?: unknown;
  source?: unknown;
  created_at?: unknown;
  updated_at?: unknown;
  last_active?: unknown;
  cwd?: unknown;
  workspace?: unknown;
  git_repo_root?: unknown;
  repo_root?: unknown;
  [k: string]: unknown;
}

export class HermesClient {
  private key: string;
  constructor(
    private baseUrl: string,
    key: string,
    private logger: Logger,
  ) {
    this.key = key;
  }

  get url(): string {
    return this.baseUrl;
  }

  private async request(
    method: string,
    path: string,
    opts: { body?: unknown; timeoutMs?: number; signal?: AbortSignal } = {},
  ): Promise<Response> {
    const headers: Record<string, string> = {
      Authorization: `Bearer ${this.key}`,
      Accept: 'application/json',
    };
    let body: string | undefined;
    if (opts.body !== undefined) {
      headers['Content-Type'] = 'application/json';
      body = JSON.stringify(opts.body);
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), opts.timeoutMs ?? 30_000);
    if (opts.signal) {
      opts.signal.addEventListener('abort', () => controller.abort(), { once: true });
    }
    try {
      return await fetch(`${this.baseUrl}${path}`, {
        method,
        headers,
        body,
        signal: controller.signal,
      });
    } catch (e) {
      throw new HermesNetworkError(e);
    } finally {
      clearTimeout(timer);
    }
  }

  async capabilities(): Promise<Capabilities | null> {
    try {
      const res = await this.request('GET', '/v1/capabilities', { timeoutMs: 10_000 });
      if (res.status === 401) throw new HermesHttpError(401, 'Unauthorized');
      if (res.status === 404) return null;
      if (!res.ok) throw new HermesHttpError(res.status, `capabilities ${res.status}`);
      const json = (await res.json()) as Record<string, unknown>;
      return { ...json, raw: json } as Capabilities;
    } catch (e) {
      if (e instanceof HermesHttpError || e instanceof HermesNetworkError) throw e;
      throw new HermesNetworkError(e);
    }
  }

  async health(): Promise<boolean> {
    try {
      const res = await fetch(`${this.baseUrl}/health`, { signal: AbortSignal.timeout(3000) });
      // A 401 still proves the server is up (auth is checked separately).
      return res.ok || res.status === 401;
    } catch {
      return false;
    }
  }

  // Paginated session listing. Returns null when the endpoint is missing.
  async listSessions(limit = 100, offset = 0): Promise<HermesSessionSummary[] | null> {
    const res = await this.request('GET', `/api/sessions?limit=${limit}&offset=${offset}`);
    if (res.status === 404) return null;
    if (res.status === 401) throw new HermesHttpError(401, 'Unauthorized');
    if (!res.ok) throw new HermesHttpError(res.status, `sessions list ${res.status}`);
    const json = (await res.json()) as unknown;
    const arr = Array.isArray(json) ? json : isPlainObject(json) ? ((json.sessions ?? json.items ?? json.data) as unknown[]) : null;
    if (!Array.isArray(arr)) return [];
    return arr.map(sessionToSummary);
  }

  async getSession(id: string): Promise<HermesSessionSummary | null> {
    const res = await this.request('GET', `/api/sessions/${encodeURIComponent(id)}`);
    if (res.status === 404) return null;
    if (!res.ok) throw new HermesHttpError(res.status, `session get ${res.status}`);
    const json = (await res.json()) as unknown;
    // The gateway wraps the record in {"object":"hermes.session","session":{…}};
    // unwrap like listSessions unwraps json.data.
    const session =
      isPlainObject(json) && isPlainObject((json as { session?: unknown }).session)
        ? (json as { session: unknown }).session
        : json;
    return sessionToSummary(session as RawSession);
  }

  async getMessages(id: string): Promise<unknown[] | null> {
    const res = await this.request('GET', `/api/sessions/${encodeURIComponent(id)}/messages`);
    if (res.status === 404) return null;
    if (!res.ok) throw new HermesHttpError(res.status, `session messages ${res.status}`);
    const json = (await res.json()) as unknown;
    if (Array.isArray(json)) return json;
    if (isPlainObject(json)) {
      const arr = (json.messages ?? json.items ?? json.data) as unknown;
      if (Array.isArray(arr)) return arr;
    }
    return [];
  }

  // POST /api/sessions/{id}/chat/stream — one agent turn over SSE.
  // `onEvent` receives deltas/progress; returns the final assistant text.
  async chatStream(
    sessionId: string,
    input: string,
    opts: {
      signal?: AbortSignal;
      onEvent?: (e: HermesTurnEvent) => void;
      timeoutMs?: number;
    } = {},
  ): Promise<{ finalText: string; delivered: boolean }> {
    const res = await this.request('POST', `/api/sessions/${encodeURIComponent(sessionId)}/chat/stream`, {
      body: { input },
      signal: opts.signal,
      timeoutMs: opts.timeoutMs ?? 300_000,
    });
    // A clear HTTP response = the gateway accepted (or rejected) the request.
    if (res.status === 401) throw new HermesHttpError(401, 'Unauthorized');
    if (res.status === 404) throw new HermesHttpError(404, 'Session not found');
    if (res.status === 409) throw new HermesHttpError(409, 'Session busy');
    if (res.status === 429) throw new HermesHttpError(429, 'Rate limited');
    if (!res.ok) throw new HermesHttpError(res.status, `chat/stream ${res.status}`);

    if (!res.body) return { finalText: '', delivered: true };
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    let finalText = '';
    let terminalSeen = false;

    const handleFrame = (frame: string) => {
      let eventName = 'message';
      let data = '';
      for (const line of frame.split('\n')) {
        if (line.startsWith('event:')) eventName = line.slice(6).trim();
        else if (line.startsWith('data:')) data += line.slice(5).trimStart() + '\n';
      }
      const payload = data.trim();
      if (!payload) return;
      let obj: unknown;
      try {
        obj = JSON.parse(payload);
      } catch {
        return;
      }
      const o = isPlainObject(obj) ? obj : {};
      switch (eventName) {
        case 'assistant.delta': {
          const chunk = firstString(o.delta, o.text, o.content, o.output) ?? '';
          if (chunk) {
            finalText += chunk;
            opts.onEvent?.({ type: 'delta', text: chunk });
          }
          break;
        }
        case 'chat.completion.chunk': {
          // OpenAI-style fallback: choices[0].delta.content
          const choices = o.choices;
          if (Array.isArray(choices)) {
            const delta = isPlainObject(choices[0]) ? choices[0].delta : null;
            const chunk = isPlainObject(delta) ? firstString(delta.content, delta.text) : null;
            if (chunk) {
              finalText += chunk;
              opts.onEvent?.({ type: 'delta', text: chunk });
            }
          }
          break;
        }
        case 'tool.started': {
          const tool = pickString(o, 'tool', 'name', 'tool_name');
          if (tool) opts.onEvent?.({ type: 'tool', tool });
          break;
        }
        case 'tool.completed': {
          const tool = pickString(o, 'tool', 'name', 'tool_name');
          if (tool) opts.onEvent?.({ type: 'tool', tool });
          break;
        }
        case 'run.completed': {
          terminalSeen = true;
          const out = pickString(o, 'output', 'final', 'text', 'content');
          if (out) finalText = out;
          opts.onEvent?.({ type: 'terminal' });
          break;
        }
        case 'error': {
          const msg = pickString(o, 'message', 'error') ?? 'hermes stream error';
          throw new Error(msg);
        }
        default:
          break;
      }
    };

    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let idx: number;
        while ((idx = buffer.indexOf('\n\n')) >= 0) {
          const frame = buffer.slice(0, idx);
          buffer = buffer.slice(idx + 2);
          if (frame.trim()) handleFrame(frame);
        }
      }
      const rest = buffer.trim();
      if (rest) handleFrame(rest);
    } catch (e) {
      // Connection loss mid-stream: the request WAS accepted; delivery is
      // uncertain. Re-throw as network error so the caller can reconcile.
      const err = new HermesNetworkError(e);
      (err as HermesNetworkError & { delivered?: boolean }).delivered = terminalSeen;
      throw err;
    }
    return { finalText, delivered: terminalSeen || finalText.length > 0 };
  }
}

export function sessionToSummary(raw: RawSession): HermesSessionSummary {
  const workspace = firstString(raw.cwd, raw.workspace, raw.git_repo_root, raw.repo_root);
  return {
    id: String(raw.id ?? ''),
    title: firstString(raw.title),
    source: firstString(raw.source),
    lastActive:
      typeof raw.last_active === 'number'
        ? raw.last_active
        : typeof raw.updated_at === 'number'
          ? raw.updated_at
          : typeof raw.created_at === 'number'
            ? raw.created_at
            : null,
    workspace,
    hasWorkspaceProof: workspace !== null,
  };
}
