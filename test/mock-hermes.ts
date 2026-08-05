// Mock Hermes API server for end-to-end tests. Implements the documented
// surface the bridge talks to: /health, /v1/capabilities, /api/sessions,
// /api/sessions/{id}, /api/sessions/{id}/messages, /api/sessions/{id}/chat/stream.
//
// Modes (flags):
//   --port N          listen port (default 8642)
//   --no-workspace    omit cwd/workspace fields from session records (contract gap)
//   --drop-after N    close the SSE connection after N assistant deltas (loss test)
//   --reject STATUS   reject chat/stream with the given HTTP status (401|404|409|429|500)
//   --busy-after N    reject chat/stream with 409 for the N-th request

import { createHash } from 'node:crypto';

const args = process.argv.slice(2);
function flag(name: string, dflt: string | null = null): string | null {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? (args[i + 1] ?? dflt ?? '') : dflt;
}
const PORT = Number(flag('port', '8642'));
const NO_WORKSPACE = args.includes('--no-workspace');
const DROP_AFTER = flag('drop-after') !== null ? Number(flag('drop-after')) : null;
const REJECT = flag('reject');
const BUSY_AFTER = flag('busy-after') !== null ? Number(flag('busy-after')) : null;
const WORD_DELAY = flag('word-delay') !== null ? Number(flag('word-delay')) : 8;

const sessions = [
  {
    id: '20260801_100000_aaaaaaaa',
    title: 'worktree review: add-base',
    source: 'cli',
    cwd: '/tmp/prd-test/wt-addbase',
    created_at: 1780000000,
    updated_at: 1780003600,
  },
  {
    id: '20260801_110000_bbbbbbbb',
    title: 'refactor helpers',
    source: 'desktop',
    cwd: '/tmp/prd-test/wt-refactor',
    created_at: 1780003600,
    updated_at: 1780007200,
  },
  {
    id: '20260802_090000_cccccccc',
    title: 'some other project',
    source: 'telegram',
    cwd: '/Users/miguel/Developments/something-else',
    created_at: 1780020000,
    updated_at: 1780023600,
  },
];

function sessionJson(s: (typeof sessions)[number]) {
  const out: Record<string, unknown> = {
    id: s.id,
    title: s.title,
    source: s.source,
    created_at: s.created_at,
    updated_at: s.updated_at,
  };
  if (!NO_WORKSPACE) out.cwd = s.cwd;
  return out;
}

// message store: id -> array of {role, content}
const messageStore = new Map<string, { role: string; content: string }[]>();
const inputLog: string[] = [];
let streamCount = 0;

function sha(s: string): string {
  return createHash('sha256').update(s).digest('hex').slice(0, 12);
}

const server = Bun.serve({
  hostname: '127.0.0.1',
  port: PORT,
  async fetch(req) {
    const url = new URL(req.url);
    const p = url.pathname;
    const m = req.method;

    const auth = req.headers.get('authorization') ?? '';

    if (m === 'GET' && p === '/health') return Response.json({ status: 'ok' });

    if (!auth.startsWith('Bearer ')) {
      return Response.json({ error: 'missing bearer' }, { status: 401 });
    }

    if (m === 'GET' && p === '/v1/capabilities') {
      return Response.json({
        object: 'hermes.api_server.capabilities',
        platform: 'hermes-agent',
        model: 'hermes-agent',
        auth: { type: 'bearer', required: true },
        features: {
          chat_completions: true,
          responses_api: true,
          run_submission: true,
          run_status: true,
          run_events_sse: true,
          session_chat_stream: true,
          session_workspace: !NO_WORKSPACE,
        },
        endpoints: {
          session_chat_stream: '/api/sessions/{id}/chat/stream',
          session_workspace: NO_WORKSPACE ? undefined : '/api/sessions/{id}',
        },
      });
    }

    if (m === 'GET' && p === '/api/sessions') {
      const limit = Number(url.searchParams.get('limit') ?? '100');
      const offset = Number(url.searchParams.get('offset') ?? '0');
      return Response.json(sessions.slice(offset, offset + limit).map(sessionJson));
    }

    const sessMatch = /^\/api\/sessions\/([^/]+)$/.exec(p);
    const msgMatch = /^\/api\/sessions\/([^/]+)\/messages$/.exec(p);
    const streamMatch = /^\/api\/sessions\/([^/]+)\/chat\/stream$/.exec(p);

    if (m === 'GET' && sessMatch) {
      const s = sessions.find((x) => x.id === sessMatch[1]);
      if (!s) return Response.json({ error: 'not found' }, { status: 404 });
      return Response.json(sessionJson(s));
    }

    if (m === 'GET' && msgMatch) {
      const id = msgMatch[1];
      if (!sessions.some((x) => x.id === id)) return Response.json({ error: 'not found' }, { status: 404 });
      const msgs = messageStore.get(id) ?? [];
      return Response.json(
        msgs.map((msg, i) => ({ id: i + 1, role: msg.role, content: msg.content, created_at: 1780000000 + i })),
      );
    }

    if (m === 'POST' && streamMatch) {
      const id = streamMatch[1];
      streamCount++;
      if (REJECT) {
        return Response.json({ error: `mock ${REJECT}` }, { status: Number(REJECT) });
      }
      if (BUSY_AFTER !== null && streamCount > BUSY_AFTER) {
        return Response.json({ error: 'busy' }, { status: 409 });
      }
      if (!sessions.some((x) => x.id === id)) {
        return Response.json({ error: 'not found' }, { status: 404 });
      }
      const body = (await req.json().catch(() => ({}))) as { input?: string };
      const input = body.input ?? '';
      inputLog.push(input);
      const store = messageStore.get(id) ?? [];
      store.push({ role: 'user', content: input });
      messageStore.set(id, store);

      // Extract marker for the reply text.
      const markerMatch = /(local-review-(?:question|batch):[0-9a-f-]+)/.exec(input);
      const marker = markerMatch ? markerMatch[1] : 'unknown';
      const reply = `[mock] reviewed request ${sha(input)} (marker ${marker.slice(0, 24)}…) — looks correct, see note about line numbering.`;

      const enc = new TextEncoder();
      const stream = new ReadableStream<Uint8Array>({
        async start(controller) {
          const delta = (t: string) => controller.enqueue(enc.encode(`event: assistant.delta\ndata: ${JSON.stringify({ delta: t })}\n\n`));
          const tool = (name: string) => controller.enqueue(enc.encode(`event: tool.started\ndata: ${JSON.stringify({ tool: name })}\n\n`));
          const done = () => controller.enqueue(enc.encode(`event: run.completed\ndata: ${JSON.stringify({ output: reply })}\n\n`));
          try {
            tool('terminal');
            const parts = reply.split(' ');
            let sent = 0;
            for (const part of parts) {
              delta(part + ' ');
              sent++;
              if (DROP_AFTER !== null && sent >= DROP_AFTER) {
                store.push({ role: 'assistant', content: parts.slice(0, sent).join(' ') });
                controller.close();
                return;
              }
              await Bun.sleep(WORD_DELAY);
            }
            store.push({ role: 'assistant', content: reply });
            done();
            controller.close();
          } catch {
            /* client gone */
          }
        },
      });
      return new Response(stream, {
        headers: { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' },
      });
    }

    return Response.json({ error: 'not found' }, { status: 404 });
  },
});

console.log(`[mock-hermes] listening on 127.0.0.1:${PORT} workspace=${!NO_WORKSPACE} drop=${DROP_AFTER ?? 'no'} reject=${REJECT ?? 'no'}`);
