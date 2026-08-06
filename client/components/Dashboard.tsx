import type { DashboardState, WorktreeState } from '../../src/shared';
import { api } from '../api';

function timeAgo(ts: number | null): string {
  if (!ts) return '—';
  const s = Math.floor(Date.now() / 1000) - ts;
  if (s < 60) return `${s}s ago`;
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  if (s < 86400) return `${Math.floor(s / 3600)}h ago`;
  return `${Math.floor(s / 86400)}d ago`;
}

function WorktreeCard({ wt, onOpen }: { wt: WorktreeState; onOpen: (id: string) => void }) {
  const busy = ['sending', 'streaming', 'reconciling'].includes(wt.bridgeState);
  return (
    <div className={`wt-card ${wt.readyForDraftPR ? 'ready' : ''}`}>
      <div className="row">
        <span className="path" title={wt.path}>{wt.path}</span>
        {!wt.available && <span className="badge bad">unavailable</span>}
        {wt.pathConfirmationRequired && <span className="badge warn">path moved — confirm</span>}
        {wt.readyForDraftPR ? (
          <span className="badge ok">ready for draft PR</span>
        ) : (
          <span className="badge dim">not ready</span>
        )}
      </div>
      <div className="row">
        {wt.detached ? (
          <span className="mono detached">detached @ {wt.head ?? '?'}</span>
        ) : (
          <span className="mono branch">⎇ {wt.branch ?? '?'}</span>
        )}
        <span className="mono faint">{wt.head ?? ''}</span>
        {wt.locked && <span className="badge warn">locked</span>}
        {wt.prunable && <span className="badge bad">prunable</span>}
      </div>
      <div className="row kv">
        <span>base <b className="mono">{wt.base ?? '—'}</b></span>
        {wt.mergeBase && <span>merge-base <b className="mono">{wt.mergeBase}</b></span>}
        {wt.ahead !== null && <span>ahead <b>{wt.ahead}</b></span>}
        {wt.behind !== null && <span>behind <b>{wt.behind}</b></span>}
      </div>
      <div className="stats">
        {wt.dirtyStaged > 0 && <span className="badge info">staged {wt.dirtyStaged}</span>}
        {wt.dirtyUnstaged > 0 && <span className="badge warn">unstaged {wt.dirtyUnstaged}</span>}
        {wt.dirtyUntracked > 0 && <span className="badge dim">untracked {wt.dirtyUntracked}</span>}
        {wt.binaryFiles > 0 && <span className="badge dim">binary {wt.binaryFiles}</span>}
        {wt.changedFiles > 0 && (
          <span className="badge info">{wt.changedFiles} files · +{wt.addedLines}/−{wt.deletedLines}</span>
        )}
        {wt.changedFiles > 0 && (
          <span className={`badge ${wt.unviewedFiles > 0 ? 'warn' : 'ok'}`}>
            {wt.viewedFiles}/{wt.changedFiles} viewed{wt.unviewedFiles > 0 ? ` · ${wt.unviewedFiles} new` : ''}
          </span>
        )}
        {wt.diffHash === null && wt.base && <span className="badge warn">diff pending</span>}
      </div>
      <div className="row">
        {wt.sessionId ? (
          <>
            <span className="badge ok">linked</span>
            <span className="mono" title={wt.sessionId}>{wt.sessionId}</span>
            {wt.sessionTitle && <span className="muted">“{wt.sessionTitle}”</span>}
            {wt.linkVerified ? (
              wt.linkMode === 'user' ? (
                <span className="badge warn" title="User-confirmed; Hermes could not prove the workspace">user-confirmed</span>
              ) : (
                <span className="badge ok">workspace verified</span>
              )
            ) : (
              <span className="badge warn">not verified</span>
            )}
          </>
        ) : (
          <span className="badge dim">unlinked</span>
        )}
        <span className={`badge ${busy ? 'warn' : 'dim'}`}>
          {busy && <span className="spin" style={{ marginRight: 4 }} />}
          {wt.bridgeState}
        </span>
        <span className="faint">refresh {timeAgo(wt.lastRefresh)}</span>
      </div>
      <div className="row threads">
        {wt.threadCounts.draft > 0 && <span className="badge info">{wt.threadCounts.draft} draft</span>}
        {wt.threadCounts.needsReview > 0 && <span className="badge warn">{wt.threadCounts.needsReview} need review</span>}
        {wt.threadCounts.submitted > 0 && <span className="badge dim">{wt.threadCounts.submitted} submitted</span>}
        {wt.threadCounts.resolved > 0 && <span className="badge ok">{wt.threadCounts.resolved} resolved</span>}
        {wt.threadCounts.draft + wt.threadCounts.submitted + wt.threadCounts.needsReview + wt.threadCounts.resolved === 0 && (
          <span className="faint">no threads</span>
        )}
      </div>
      {wt.readyReason && <div className="muted" style={{ fontSize: 12 }}>why: {wt.readyReason}</div>}
      {wt.linkBlockedReason && <div className="faint" style={{ fontSize: 12 }}>link blocked: {wt.linkBlockedReason}</div>}
      {wt.errors.map((e, i) => (
        <div key={i} className="err">⚠ {e}</div>
      ))}
      <div className="actions">
        <button className="primary" onClick={() => onOpen(wt.id)}>Open review</button>
      </div>
    </div>
  );
}

export function Dashboard({ state, onOpen }: { state: DashboardState; onOpen: (id: string) => void }) {
  return (
    <div>
      <div className="toolbar">
        <span className="muted">
          {state.worktrees.length} worktree(s) · common dir{' '}
          <span className="mono">{state.repo?.commonDir}</span>
        </span>
        <div className="spacer" />
        <button onClick={() => void api.refresh()}>Refresh</button>
      </div>
      {state.worktrees.length === 0 ? (
        <div className="empty">
          No worktrees found. Add one with <span className="mono">git worktree add &lt;path&gt; &lt;branch&gt;</span>
        </div>
      ) : (
        <div className="wt-grid">
          {state.worktrees.map((wt) => (
            <WorktreeCard key={wt.id} wt={wt} onOpen={onOpen} />
          ))}
        </div>
      )}
    </div>
  );
}
