// Phase 0 contract gate. Proves (or blocks on) the ability of the Hermes
// Sessions API to prove the effective worktree of a linked session.
//
// The installed API has documented gaps:
//   - session responses omit cwd / git_repo_root
//   - listing cannot filter or verify by workspace
//   - chat accepts a session_id without proving its effective worktree
//   - /chat/stream reports only the turn created by that request; there is no
//     general event stream for work started through Desktop or another surface
//
// The gate detects these gaps at runtime. When a gap is detected, message
// flows (clarify / submit) stay disabled and the UI shows the minimal
// official API change required. No workaround uses internal WebSockets,
// private databases, Desktop state, or prompt-only path instructions.

import { HermesClient, HermesHttpError, HermesNetworkError } from './client';
import { Logger } from '../util';
import { realpathSync } from 'node:fs';
import type { ContractResult, ContractCheck, ContractGap } from '../shared';

export const WORKSPACE_KEYS = ['cwd', 'workspace', 'git_repo_root', 'repo_root'];

export async function runContractGate(
  client: HermesClient,
  logger: Logger,
): Promise<ContractResult> {
  const checks: ContractCheck[] = [];
  let capabilitiesRaw: Record<string, unknown> | null = null;

  const add = (id: string, label: string, ok: boolean, detail: string) =>
    checks.push({ id, label, ok, detail });

  // 1. Reachability
  const reachable = await client.health().catch(() => false);
  add(
    'reachable',
    'Hermes API server reachable',
    reachable,
    reachable
      ? `GET /health ok at ${client.url}`
      : `No response from ${client.url}. Start the gateway: hermes gateway`,
  );

  let authOk = false;
  if (reachable) {
    try {
      const caps = await client.capabilities();
      if (caps) {
        authOk = true;
        capabilitiesRaw = caps.raw;
        add(
          'auth',
          'Bearer authentication accepted',
          true,
          `GET /v1/capabilities returned ${caps.object ?? 'capabilities'}`,
        );
      } else {
        add('auth', 'Bearer authentication accepted', false, 'GET /v1/capabilities returned 404');
      }
    } catch (e) {
      if (e instanceof HermesHttpError) {
        add(
          'auth',
          'Bearer authentication accepted',
          false,
          e.status === 401
            ? '401 Unauthorized — API_SERVER_KEY missing or wrong'
            : `GET /v1/capabilities failed: HTTP ${e.status}`,
        );
      } else {
        add('auth', 'Bearer authentication accepted', false, `Network error: ${String(e)}`);
      }
    }
  } else {
    add('auth', 'Bearer authentication accepted', false, 'Skipped: server unreachable');
  }

  // 2. Capabilities surface
  const features = (capabilitiesRaw?.features ?? {}) as Record<string, unknown>;
  const endpoints = (capabilitiesRaw?.endpoints ?? {}) as Record<string, unknown>;
  const hasSessionChatStream =
    features.session_chat_stream === true ||
    typeof endpoints.session_chat_stream === 'string' ||
    typeof endpoints['sessions.chat_stream'] === 'string' ||
    Array.isArray(endpoints.session);
  add(
    'session_api',
    'Sessions API advertised',
    hasSessionChatStream || authOk,
    hasSessionChatStream
      ? 'session_chat_stream advertised in /v1/capabilities'
      : 'No session_* entries in /v1/capabilities',
  );

  // 3. Session listing works
  let listed = false;
  let sampleWorkspaceKey: string | null = null;
  if (authOk) {
    try {
      const sessions = await client.listSessions(20, 0);
      if (sessions === null) {
        add('sessions_list', 'GET /api/sessions works', false, 'Endpoint returned 404');
      } else {
        listed = true;
        add(
          'sessions_list',
          'GET /api/sessions works',
          true,
          `Listed ${sessions.length} session(s)`,
        );
        for (const s of sessions) {
          if (s.hasWorkspaceProof) {
            sampleWorkspaceKey = s.workspace;
            break;
          }
        }
      }
    } catch (e) {
      if (e instanceof HermesHttpError) {
        add('sessions_list', 'GET /api/sessions works', false, `HTTP ${e.status}`);
      } else {
        add('sessions_list', 'GET /api/sessions works', false, `Network error: ${String(e)}`);
      }
    }
  } else {
    add('sessions_list', 'GET /api/sessions works', false, 'Skipped: not authenticated');
  }

  // 4. Workspace proof in session responses
  const workspaceProof =
    sampleWorkspaceKey !== null ||
    (listed && features.session_workspace === true) ||
    typeof endpoints.session_workspace === 'string';
  add(
    'workspace_proof',
    'Session responses prove their workspace',
    workspaceProof,
    workspaceProof
      ? sampleWorkspaceKey
        ? `Session records expose a workspace field (e.g. ${sampleWorkspaceKey})`
        : 'Advertised by capabilities'
      : 'Session records omit cwd / git_repo_root / workspace fields',
  );

  // 5. Listing can filter/verify by workspace
  const workspaceFilter =
    features.session_workspace_filter === true ||
    typeof endpoints.session_workspace_filter === 'string';
  add(
    'workspace_filter',
    'Session listing filters by workspace',
    workspaceFilter,
    workspaceFilter
      ? 'Workspace filter advertised'
      : 'No workspace filter parameter on GET /api/sessions',
  );

  // 6. External live task status (beyond the turn this bridge starts)
  const runStatus = features.run_status === true || features.run_events_sse === true;
  const sessionEvents =
    features.session_events === true ||
    features.session_status === true ||
    typeof endpoints.session_events === 'string' ||
    typeof endpoints.session_status === 'string';
  add(
    'external_live_status',
    'External live session status available',
    sessionEvents,
    sessionEvents
      ? 'Session-level event/status endpoint advertised'
      : runStatus
        ? 'Only per-run status is available (/v1/runs/{id}); no general session event stream for work started on other surfaces'
        : 'No run or session status surface advertised',
  );

  // Gap classification
  let gap: ContractGap | null = null;
  let messageFlowsEnabled = true;
  if (!workspaceProof) {
    gap = {
      id: 'workspace_proof',
      title: 'Sessions API cannot prove the effective worktree',
      description:
        'Session responses omit the effective workspace, so the bridge cannot verify that a linked session belongs to this worktree, and cannot prove that a chat turn runs in that exact worktree.',
      api_change:
        'Return a sanitized effective workspace (cwd / git_repo_root) on GET /api/sessions and GET /api/sessions/{id}; bind session chat to that workspace or accept and return an explicit validated worktree; advertise the contract in /v1/capabilities.',
    };
    messageFlowsEnabled = false;
  } else if (!sessionEvents) {
    gap = {
      id: 'external_live_status',
      title: 'No general external live task status',
      description:
        '/chat/stream reports only the turn created by this request. Work started through Desktop or another Hermes surface has no external event stream the bridge can subscribe to.',
      api_change:
        'Add an authenticated session-status or session-event endpoint so external activity on a session is observable without internal WebSockets or database access.',
    };
    // Message flows still work; only "live Hermes state" display is unavailable.
  }

  // 'blocked' = setup-level failure (server unreachable / auth failed):
  // the operator must fix Hermes setup.
  // 'degraded' = setup is fine but a documented API gap exists (e.g. no
  // workspace proof): local review works, message flows stay off.
  const status: ContractResult['status'] = !reachable
    ? 'blocked'
    : !authOk
      ? 'blocked'
      : !workspaceProof || gap
        ? 'degraded'
        : 'ok';

  logger.info(
    `Contract gate: ${status} (reachable=${reachable} auth=${authOk} workspaceProof=${workspaceProof} liveStatus=${sessionEvents})`,
  );

  return {
    status,
    checkedAt: Date.now(),
    hermesReachable: reachable,
    authOk,
    capabilities: capabilitiesRaw,
    checks,
    gap,
    messageFlowsEnabled,
  };
}

export function sessionWorkspaceMatches(
  sessionWorkspace: string | null,
  worktreePath: string,
): boolean {
  if (!sessionWorkspace) return false;
  // macOS /tmp -> /private/tmp and other symlinks: compare real paths so the
  // workspace reported by Hermes matches the git-discovered worktree path.
  const canon = (p: string): string => {
    try {
      return realpathSync(p);
    } catch {
      return p.replace(/\/+$/, '');
    }
  };
  const a = canon(sessionWorkspace);
  const b = canon(worktreePath);
  return a === b || a.startsWith(b + '/') || b.startsWith(a + '/');
}
