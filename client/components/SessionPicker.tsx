import { useEffect, useState } from 'react';
import { api, ApiError } from '../api';
import type { HermesSessionSummary } from '../../src/shared';

export function SessionPicker({
  worktreeId,
  currentSession,
  onPicked,
  onClose,
}: {
  worktreeId: string;
  currentSession: string | null;
  onPicked: () => void;
  onClose: () => void;
}) {
  const [q, setQ] = useState('');
  const [sessions, setSessions] = useState<HermesSessionSummary[]>([]);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  // Explicit override step: the user must tick a checkbox to link a session
  // whose workspace Hermes cannot prove (v1 override).
  const [pending, setPending] = useState<{ session: HermesSessionSummary; reason: string } | null>(null);
  const [confirmed, setConfirmed] = useState(false);

  useEffect(() => {
    let alive = true;
    const t = setTimeout(() => {
      api.hermesSessions(q)
        .then((r) => {
          if (!alive) return;
          setSessions(r.sessions);
          if (r.error) setErr(r.error);
        })
        .catch((e) => alive && setErr(String(e)));
    }, 200);
    return () => {
      alive = false;
      clearTimeout(t);
    };
  }, [q]);

  const pick = async (s: HermesSessionSummary) => {
    setBusy(true);
    setErr(null);
    try {
      await api.link(worktreeId, s.id);
      onPicked();
      onClose();
    } catch (e) {
      const msg = e instanceof ApiError ? e.message : String(e);
      if (msg.includes('confirm:true')) {
        setPending({ session: s, reason: msg });
      } else {
        setErr(msg);
      }
    } finally {
      setBusy(false);
    }
  };

  const confirmLink = async () => {
    if (!pending) return;
    setBusy(true);
    setErr(null);
    try {
      await api.link(worktreeId, pending.session.id, true);
      onPicked();
      onClose();
    } catch (e) {
      setErr(e instanceof ApiError ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  const unlink = async () => {
    setBusy(true);
    setErr(null);
    try {
      await api.unlink(worktreeId);
      onPicked();
      onClose();
    } catch (e) {
      setErr(e instanceof ApiError ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal" onClick={(e) => e.stopPropagation()}>
        <div className="modal-head">
          <h3>Link a Hermes session to this worktree</h3>
          <button onClick={onClose}>✕</button>
        </div>
        <div className="modal-body">
          {currentSession && (
            <div className="notice ok" style={{ margin: 0 }}>
              Currently linked: <span className="mono">{currentSession}</span>{' '}
              <button className="danger" onClick={() => void unlink()} disabled={busy}>
                Unlink
              </button>
            </div>
          )}
          <p className="muted" style={{ fontSize: 12 }}>
            One session per worktree. The mapping is explicit and survives branch changes. Sessions whose
            workspace does not match this worktree require manual confirmation.
          </p>
          <input
            placeholder="Search by session id, title, or workspace…"
            value={q}
            onChange={(e) => setQ(e.target.value)}
            style={{ width: '100%' }}
          />
          {err && <div className="error-text" style={{ marginTop: 6 }}>{err}</div>}
          {sessions.length === 0 && <div className="empty">No sessions found</div>}
          {sessions.map((s) => (
            <div key={s.id} className="session-row" onClick={() => void pick(s)}>
              <span className="id">{s.id}</span>
              <span className="meta">
                {s.title && <span>“{s.title}”</span>}
                <span>{s.source ?? '—'}</span>
                {s.hasWorkspaceProof ? (
                  <span className="badge ok" style={{ fontSize: 10 }}>workspace: {s.workspace}</span>
                ) : (
                  <span className="badge warn" style={{ fontSize: 10 }}>no workspace proof</span>
                )}
              </span>
            </div>
          ))}
        </div>

        {pending && (
          <div className="modal-backdrop" style={{ position: 'absolute' }}>
            <div className="modal confirm-modal">
              <div className="modal-head">
                <h3>Confirm unverified link</h3>
                <button onClick={() => setPending(null)}>✕</button>
              </div>
              <div className="modal-body">
                <div className="notice warn">
                  Hermes cannot prove this session belongs to this worktree. The session will be linked as{' '}
                  <b>user-confirmed (unverified)</b> and review batches will be sent to it on your word.
                  <br />
                  <span className="muted">{pending.reason}</span>
                </div>
                <label style={{ display: 'flex', gap: 8, alignItems: 'flex-start', margin: '10px 0' }}>
                  <input type="checkbox" checked={confirmed} onChange={(e) => setConfirmed(e.target.checked)} />
                  <span style={{ fontSize: 13 }}>
                    I confirm <span className="mono">{pending.session.id}</span> belongs to this worktree.
                  </span>
                </label>
                {err && <div className="error-text">{err}</div>}
                <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end' }}>
                  <button onClick={() => setPending(null)} disabled={busy}>Cancel</button>
                  <button className="danger" onClick={() => void confirmLink()} disabled={busy || !confirmed}>
                    {busy ? 'Linking…' : 'Link (unverified)'}
                  </button>
                </div>
              </div>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
