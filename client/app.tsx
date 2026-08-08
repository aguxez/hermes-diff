import { useEffect, useState, useCallback } from 'react';
import { api, setCsrf } from './api';
import type { DashboardState } from '../src/shared';
import { SetupPanel } from './components/SetupPanel';
import { Dashboard } from './components/Dashboard';
import { Review } from './components/Review';
import { parseReviewRoute, reviewSearch } from './review-navigation';

type View = { kind: 'dashboard' } | { kind: 'review'; worktreeId: string };

function viewFromLocation(): View {
  const route = parseReviewRoute(window.location.search);
  return route ? { kind: 'review', worktreeId: route.worktreeId } : { kind: 'dashboard' };
}

export function App() {
  const [state, setState] = useState<DashboardState | null>(null);
  const [view, setView] = useState<View>(viewFromLocation);
  const [loadError, setLoadError] = useState<string | null>(null);

  useEffect(() => {
    const onPopState = () => setView(viewFromLocation());
    window.addEventListener('popstate', onPopState);
    return () => window.removeEventListener('popstate', onPopState);
  }, []);

  useEffect(() => {
    let alive = true;
    api.state()
      .then((s) => {
        if (!alive) return;
        setCsrf(s.csrfToken);
        setState(s);
      })
      .catch((e) => alive && setLoadError(String(e)));
    return () => {
      alive = false;
    };
  }, []);

  // Live updates over SSE.
  useEffect(() => {
    const es = new EventSource('/api/events');
    es.onmessage = (ev) => {
      try {
        const msg = JSON.parse(ev.data) as { type: string; state?: DashboardState };
        if (msg.type === 'state' && msg.state) {
          setCsrf(msg.state.csrfToken);
          setState(msg.state);
        }
      } catch {
        /* ignore malformed frame */
      }
    };
    return () => es.close();
  }, []);

  // Rescan when the application regains focus.
  useEffect(() => {
    const onVis = () => {
      if (document.visibilityState === 'visible') void api.refresh().catch(() => undefined);
    };
    document.addEventListener('visibilitychange', onVis);
    return () => document.removeEventListener('visibilitychange', onVis);
  }, []);

  const openReview = useCallback((worktreeId: string) => {
    const search = reviewSearch(window.location.search, worktreeId, null);
    window.history.pushState(null, '', `${window.location.pathname}${search}`);
    setView({ kind: 'review', worktreeId });
  }, []);
  const back = useCallback(() => {
    const search = reviewSearch(window.location.search, null, null);
    window.history.pushState(null, '', `${window.location.pathname}${search}`);
    setView({ kind: 'dashboard' });
  }, []);

  if (loadError) {
    return (
      <div className="header">
        <div className="brand">hermes-<span>review</span></div>
      </div>
    );
  }
  if (!state) {
    return (
      <div className="header">
        <div className="brand">hermes-<span>review</span></div>
        <div className="muted">Loading…</div>
      </div>
    );
  }

  const blocked = !state.contract.hermesReachable || !state.contract.authOk || !state.contract.messageFlowsEnabled;

  return (
    <div>
      <div className="header">
        <button onClick={view.kind === 'review' ? back : undefined} disabled={view.kind === 'dashboard'} style={{ visibility: view.kind === 'review' ? 'visible' : 'hidden' }}>
          ← Dashboard
        </button>
        <div className="brand">
          hermes-<span>review</span>
        </div>
        {state.repo?.valid ? (
          <div className="crumb mono">{state.repo.lastPath}</div>
        ) : (
          <div className="crumb" style={{ color: 'var(--red)' }}>
            {state.repo?.error ?? 'no repository'}
          </div>
        )}
        <div className="spacer" />
        {blocked ? (
          <span className="badge bad">Hermes setup required</span>
        ) : state.contract.status === 'degraded' ? (
          <span className="badge warn">Contract degraded</span>
        ) : (
          <span className="badge ok">Hermes flows enabled</span>
        )}
        <span className="badge dim">Bun {state.setup.version}</span>
      </div>

      {state.repo?.valid === false ? (
        <div className="notice err">
          {state.repo.error}. Run the bridge from inside a git repository:
          <div className="cli-code">bun run start -- --repo "$PWD" --host 127.0.0.1 --port 47831</div>
        </div>
      ) : (
        <>
          <SetupPanel contract={state.contract} setup={state.setup} onRecheck={() => void api.recheckContract().catch(() => undefined)} />
          {view.kind === 'review' ? (
            <Review
              worktreeId={view.worktreeId}
              worktree={state.worktrees.find((w) => w.id === view.worktreeId)}
              onBack={back}
              contractEnabled={state.contract.messageFlowsEnabled}
            />
          ) : (
            <Dashboard state={state} onOpen={openReview} />
          )}
        </>
      )}
    </div>
  );
}
