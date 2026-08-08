import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import * as React from 'react';
import { Diff } from 'react-diff-view';
import type { DiffFile, DiffSnapshot, ReviewThread, OperationView, WorktreeState } from '../../src/shared';
import { api, ApiError } from '../api';
import {
  toRdvHunks,
  fileTokens,
  threadWidgetKey,
  changeKeyAt,
  changeToAnchor,
  anchorLabel,
  fileHeader,
  changeKey,
  rangeSelection,
  sideRangeKeys,
  type RdvHunk,
  type RdvChange,
  type Anchor,
  type RangeSelection,
} from '../diff-utils';
import {
  activeReviewFile,
  captureReviewScroll,
  parseReviewRoute,
  restoreReviewScroll,
  reviewSearch,
  reviewScrollStorageKey,
  type ReviewScrollPosition,
} from '../review-navigation';
import { SessionPicker } from './SessionPicker';

interface ComposerState {
  file: string;
  anchor: Anchor;
}

function threadLineLabel(t: ReviewThread): string {
  const start = t.currentLine ?? t.originalLine;
  return t.endLine != null ? `lines ${start}–${t.endLine}` : `line ${start}`;
}

function statusClass(f: DiffFile): string {
  switch (f.status) {
    case 'added': return 'status-a';
    case 'deleted': return 'status-d';
    case 'renamed': return 'status-r';
    case 'untracked': return 'status-u';
    default: return 'status-m';
  }
}

const REVIEW_HEADER_BOTTOM = 45;

function routeFileForWorktree(worktreeId: string): string | null {
  const route = parseReviewRoute(window.location.search);
  return route?.worktreeId === worktreeId ? route.filePath : null;
}

function readReviewScroll(worktreeId: string): ReviewScrollPosition | null {
  try {
    const raw = window.sessionStorage.getItem(reviewScrollStorageKey(worktreeId));
    if (!raw) return null;
    const value = JSON.parse(raw) as Partial<ReviewScrollPosition>;
    if (typeof value.filePath !== 'string' || typeof value.offset !== 'number' || !Number.isFinite(value.offset)) return null;
    return { filePath: value.filePath, offset: value.offset };
  } catch {
    return null;
  }
}

// Toggle button for the per-file review-progress marker. A viewed file stays
// marked only while its diff content is unchanged; new updates reopen it.
function ViewToggle({
  file,
  viewsBusy,
  onToggleViewed,
}: {
  file: DiffFile;
  viewsBusy: boolean;
  onToggleViewed: (f: DiffFile) => void;
}) {
  return (
    <button
      className="view-toggle"
      disabled={viewsBusy}
      title={file.viewed ? 'Mark as not viewed' : 'Mark as viewed (reopens on new updates)'}
      onClick={(e) => {
        e.stopPropagation();
        onToggleViewed(file);
      }}
    >
      {file.viewed ? '✓ viewed' : '○ mark viewed'}
    </button>
  );
}

// Chevron that collapses/expands a diff file block. Collapse is derived from
// the viewed marker (GitHub-style: viewed files stay collapsed across
// reloads) plus a session-only manual override.
function CollapseToggle({
  collapsed,
  onToggle,
}: {
  collapsed: boolean;
  onToggle: () => void;
}) {
  return (
    <button
      className="collapse-toggle"
      title={collapsed ? 'Expand file' : 'Collapse file'}
      onClick={(e) => {
        e.stopPropagation();
        onToggle();
      }}
    >
      {collapsed ? '▸' : '▾'}
    </button>
  );
}

// ---- thread widget --------------------------------------------------------
function ThreadBox({
  t,
  onChanged,
  canAsk,
}: {
  t: ReviewThread;
  onChanged: () => void;
  canAsk: boolean;
}) {
  const [reply, setReply] = useState('');
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const act = async (fn: () => Promise<unknown>) => {
    setBusy(true);
    setErr(null);
    try {
      await fn();
      onChanged();
    } catch (e) {
      setErr(e instanceof ApiError ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="thread-box">
      <div className="meta">
        <span className="mono">{t.side} {threadLineLabel(t)}</span>
        {t.hunkHeader && <span className="mono"> {t.hunkHeader}</span>}
        {t.needsReview && <span className="badge warn" style={{ marginLeft: 6 }}>needs review</span>}
        {t.resolved && <span className="badge ok" style={{ marginLeft: 6 }}>resolved</span>}
        {t.state === 'submitted' && <span className="badge dim" style={{ marginLeft: 6 }}>submitted</span>}
      </div>
      {t.anchorNote && <div className="faint" style={{ fontSize: 11, marginBottom: 4 }}>anchor: {t.anchorNote}</div>}
      {t.messages.map((m) => (
        <div key={m.id} className={`msg ${m.role}`}>
          <span className="who">{m.role === 'hermes' ? 'Hermes' : 'You'}:</span> {m.body}
        </div>
      ))}
      {err && <div className="error-text">{err}</div>}
      {!t.resolved && (
        <div style={{ display: 'flex', gap: 6, marginTop: 6 }}>
          <input
            placeholder="Reply…"
            value={reply}
            onChange={(e) => setReply(e.target.value)}
            style={{ flex: 1 }}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && reply.trim()) void act(() => api.reply(t.id, reply.trim()).then(() => setReply('')));
            }}
          />
          <button disabled={busy || !reply.trim()} onClick={() => void act(() => api.reply(t.id, reply.trim()).then(() => setReply('')))}>
            Reply
          </button>
        </div>
      )}
      <div className="thread-actions">
        {t.resolved ? (
          <button disabled={busy} onClick={() => void act(() => api.reopen(t.id))}>Reopen</button>
        ) : (
          <button disabled={busy} onClick={() => void act(() => api.resolve(t.id))}>Resolve</button>
        )}
        {canAsk && (
          <AskButton
            kind="thread"
            target={t.id}
            label={`Ask Hermes about ${threadLineLabel(t)}`}
            onDone={onChanged}
          />
        )}
      </div>
    </div>
  );
}

function ThreadChip({
  t,
  expanded,
  onClick,
}: {
  t: ReviewThread;
  expanded: boolean;
  onClick: () => void;
}) {
  const cls = t.needsReview ? 'thread-chip needs-review' : t.resolved ? 'thread-chip resolved' : 'thread-chip';
  const label = t.needsReview ? '?' : t.resolved ? '✓' : `${t.messages.length}`;
  return (
    <button className={cls} onClick={onClick} title={`${t.messages.length} comment(s)${t.needsReview ? ' — needs review' : ''}`}>
      {label}{expanded ? ' ▾' : ''}
    </button>
  );
}

// ---- ask modal -------------------------------------------------------------
function AskButton({
  kind,
  target,
  label,
  onDone,
  disabled,
}: {
  kind: 'thread' | 'worktree';
  target: string;
  label: string;
  onDone: () => void;
  disabled?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const [q, setQ] = useState('');
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const send = async () => {
    if (!q.trim()) return;
    setBusy(true);
    setErr(null);
    try {
      if (kind === 'thread') await api.askThread(target, q.trim());
      else await api.askWorktree(target, q.trim());
      setOpen(false);
      setQ('');
      onDone();
    } catch (e) {
      setErr(e instanceof ApiError ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <button disabled={disabled} onClick={() => setOpen(true)}>{label}</button>
      {open && (
        <div className="modal-backdrop" onClick={() => setOpen(false)}>
          <div className="modal" onClick={(e) => e.stopPropagation()}>
            <div className="modal-head">
              <h3>Ask Hermes</h3>
              <button onClick={() => setOpen(false)}>✕</button>
            </div>
            <div className="modal-body">
              <p className="muted" style={{ fontSize: 12, marginTop: 0 }}>
                Sent only to the linked session, with the worktree/diff identity and this thread's context.
                Other draft comments are never included.
              </p>
              <textarea
                value={q}
                onChange={(e) => setQ(e.target.value)}
                placeholder="Your question about this code…"
                style={{ width: '100%' }}
              />
              {err && <div className="error-text">{err}</div>}
              <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 6, marginTop: 8 }}>
                <button onClick={() => setOpen(false)}>Cancel</button>
                <button className="primary" disabled={busy || !q.trim()} onClick={() => void send()}>
                  {busy ? 'Sending…' : 'Send to Hermes'}
                </button>
              </div>
            </div>
          </div>
        </div>
      )}
    </>
  );
}

// ---- composer ----------------------------------------------------------------
function Composer({
  file,
  anchor,
  onCancel,
  onSaved,
}: {
  file: string;
  anchor: Anchor;
  onCancel: () => void;
  onSaved: () => void;
}) {
  const [text, setText] = useState('');
  const [side, setSide] = useState<'old' | 'new'>(anchor.side);
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const isContext = anchor.change.type === 'normal' && anchor.endLine == null;

  const save = async () => {
    if (!text.trim()) return;
    setBusy(true);
    setErr(null);
    try {
      await api.addThread(
        (window as unknown as { __wtId: string }).__wtId,
        { file, side, line: anchor.line, endLine: anchor.endLine ?? undefined, text: text.trim() },
      );
      onSaved();
    } catch (e) {
      setErr(e instanceof ApiError ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="composer">
      {isContext ? (
        <div className="side-toggle">
          Comment on:
          <label><input type="radio" checked={side === 'old'} onChange={() => setSide('old')} /> old line {anchor.change.oldLineNumber}</label>
          <label><input type="radio" checked={side === 'new'} onChange={() => setSide('new')} /> new line {anchor.change.newLineNumber}</label>
        </div>
      ) : (
        <div className="side-toggle">{anchorLabel(anchor)}</div>
      )}
      <textarea
        value={text}
        onChange={(e) => setText(e.target.value)}
        placeholder="Leave a review comment (draft, stays local until you submit)…"
      />
      {err && <div className="err">{err}</div>}
      <div className="actions">
        <button onClick={onCancel}>Cancel</button>
        <button className="primary" disabled={busy || !text.trim()} onClick={() => void save()}>
          {busy ? 'Saving…' : 'Add draft comment'}
        </button>
      </div>
    </div>
  );
}

// Minimal TokenNode shape for the renderToken callback. Token trees come from
// refractor via react-diff-view's tokenize; rendered as React elements only.
type TokenNodeLike = {
  type: string;
  tagName?: string;
  properties?: Record<string, unknown>;
  value?: string;
  children?: TokenNodeLike[];
};

function renderToken(
  token: TokenNodeLike,
  renderDefault: (token: TokenNodeLike, index: number) => React.ReactNode,
  index: number,
): React.ReactNode {
  if (token.type === 'text') return renderDefault(token, index);
  const tagName = token.tagName ?? 'span';
  const cls = Array.isArray(token.properties?.className)
    ? (token.properties!.className as string[]).join(' ')
    : undefined;
  return React.createElement(tagName, { key: index, className: cls }, (token.children ?? []).map((c, i) => renderDefault(c, i)));
}

// ---- diff block --------------------------------------------------------------
function DiffBlock({
  file,
  threads,
  onThreadsChanged,
  canAsk,
  onToggleViewed,
  viewsBusy,
  collapsed,
  onSetCollapsed,
}: {
  file: DiffFile;
  threads: ReviewThread[];
  onThreadsChanged: () => void;
  canAsk: boolean;
  onToggleViewed: (f: DiffFile) => void;
  viewsBusy: boolean;
  collapsed: boolean;
  onSetCollapsed: (path: string, collapsed: boolean) => void;
}) {
  const [composer, setComposer] = useState<ComposerState | null>(null);
  const [expandedThread, setExpandedThread] = useState<string | null>(null);
  const [activeRange, setActiveRange] = useState<RangeSelection | null>(null);
  const [dragging, setDragging] = useState(false);
  const dragStartRef = useRef<RdvChange | null>(null);
  const pendingRangeRef = useRef<RangeSelection | null>(null);
  const lastAnchorRef = useRef<Anchor | null>(null);
  const hunks = useMemo(() => toRdvHunks(file), [file]);
  const tokens = useMemo(() => fileTokens(file, hunks), [file, hunks]);

  const fileThreads = useMemo(() => threads.filter((t) => t.filePath === file.path), [threads, file.path]);

  // A fresh diff invalidates drag anchors and shift-click range starts.
  useEffect(() => {
    dragStartRef.current = null;
    pendingRangeRef.current = null;
    lastAnchorRef.current = null;
    setActiveRange(null);
    setDragging(false);
  }, [file]);

  // Highlight ranges of committed multi-line threads (skips stale ones).
  const threadRangeKeys = useMemo(() => {
    const keys = new Set<string>();
    for (const t of fileThreads) {
      if (t.needsReview || t.endLine == null) continue;
      for (const k of sideRangeKeys(hunks, t.side, t.currentLine ?? t.originalLine, t.endLine)) keys.add(k);
    }
    return keys;
  }, [fileThreads, hunks]);

  const openComposer = useCallback(
    (a: Anchor | null) => {
      if (!a) return;
      setComposer({ file: file.path, anchor: a });
    },
    [file.path],
  );

  const closeComposer = useCallback(() => {
    setComposer(null);
    setActiveRange(null);
  }, []);

  // Drag selection: mousedown starts, mouseenter extends while the button is
  // held, mouseup (on a cell or anywhere on the window) finalizes. The
  // in-flight selection lives in a ref so the finalize path never reads a
  // stale render closure.
  const handleMouseDown = useCallback(
    (arg: { change: RdvChange }, e: React.MouseEvent) => {
      if (e.button !== 0) return;
      e.preventDefault(); // no text selection while dragging over code
      dragStartRef.current = arg.change;
      lastAnchorRef.current = changeToAnchor(arg.change);
      const r = rangeSelection(hunks, arg.change, arg.change);
      if (r) {
        pendingRangeRef.current = r;
        setActiveRange(r);
      }
      setDragging(true);
    },
    [hunks],
  );

  const handleMouseEnter = useCallback(
    (arg: { change: RdvChange }) => {
      if (!dragStartRef.current) return;
      const r = rangeSelection(hunks, dragStartRef.current, arg.change);
      if (r) {
        pendingRangeRef.current = r;
        setActiveRange(r);
      }
    },
    [hunks],
  );

  const finalizeDrag = useCallback(() => {
    if (!dragStartRef.current) return;
    dragStartRef.current = null;
    setDragging(false);
    // Keep activeRange so the composer keeps the range highlighted.
    const r = pendingRangeRef.current;
    pendingRangeRef.current = null;
    if (r) openComposer(r.anchor);
  }, [openComposer]);

  useEffect(() => {
    if (!dragging) return;
    const up = () => finalizeDrag();
    window.addEventListener('mouseup', up);
    return () => window.removeEventListener('mouseup', up);
  }, [dragging, finalizeDrag]);

  const handleMouseUp = useCallback(() => {
    finalizeDrag();
  }, [finalizeDrag]);

  // Shift-click extends the range from the last clicked line (GitHub-style).
  const handleClick = useCallback(
    (arg: { change: RdvChange }, e: React.MouseEvent) => {
      if (!e.shiftKey) return; // plain clicks are handled by mouse down/up
      const from = lastAnchorRef.current;
      if (from) {
        const r = rangeSelection(hunks, from.change, arg.change);
        if (r) {
          setActiveRange(r);
          openComposer(r.anchor);
          return;
        }
      }
      const a = changeToAnchor(arg.change);
      if (a) {
        setActiveRange(rangeSelection(hunks, arg.change, arg.change));
        openComposer(a);
      }
    },
    [hunks, openComposer],
  );

  const generateLineClassName = useCallback(
    (genArg: { changes: RdvChange[]; defaultGenerate: () => string }) => {
      const base = genArg.defaultGenerate();
      const c = genArg.changes[0];
      if (!c) return base;
      const k = changeKey(c);
      if (activeRange?.keys.has(k)) return `${base} range-selected`.trim();
      if (threadRangeKeys.has(k)) return `${base} thread-range`.trim();
      return base;
    },
    [activeRange, threadRangeKeys],
  );

  // Inline widgets: chips under their line, the expanded thread box under the
  // END of its range, and the composer under the end of the active selection
  // (GitHub renders comment boxes below the last selected line). A composer
  // takes over the slot of a thread anchored at the same spot.
  const widgets = useMemo(() => {
    const map: Record<string, React.ReactNode> = {};
    const composerKey = composer ? changeKeyAt(hunks, composer.anchor.side, composer.anchor.endLine ?? composer.anchor.line) : null;
    const threadAnchor = (t: ReviewThread): Anchor => ({
      side: t.side,
      line: t.currentLine ?? t.originalLine,
      endLine: null,
      change: t.side === 'new'
        ? { type: 'normal' as const, content: '', oldLineNumber: t.currentLine ?? t.originalLine, newLineNumber: t.currentLine ?? t.originalLine }
        : { type: 'delete' as const, content: '', lineNumber: t.currentLine ?? t.originalLine },
    });
    for (const t of fileThreads) {
      const key = threadWidgetKey(file, t);
      if (!key) continue;
      if (key === composerKey) continue; // composer owns this slot
      if (expandedThread === t.id) {
        map[key] = (
          <div style={{ padding: '2px 0' }}>
            <ThreadBox t={t} onChanged={onThreadsChanged} canAsk={canAsk} />
            <div style={{ display: 'flex', gap: 4, alignItems: 'center', marginTop: 4 }}>
              <button
                className="comment-trigger"
                title="Add comment"
                onClick={(e) => {
                  e.stopPropagation();
                  setComposer({ file: file.path, anchor: threadAnchor(t) });
                }}
              >＋</button>
            </div>
          </div>
        );
      } else {
        map[key] = (
          <div style={{ display: 'flex', gap: 4, alignItems: 'center' }}>
            <ThreadChip t={t} expanded={expandedThread === t.id} onClick={() => setExpandedThread(expandedThread === t.id ? null : t.id)} />
            <button
              className="comment-trigger"
              title="Add comment"
              onClick={(e) => {
                e.stopPropagation();
                setComposer({ file: file.path, anchor: threadAnchor(t) });
              }}
            >＋</button>
          </div>
        );
      }
    }
    if (composer && composerKey) {
      map[composerKey] = (
        <div style={{ padding: '2px 0' }}>
          <Composer
            file={composer.file}
            anchor={composer.anchor}
            onCancel={closeComposer}
            onSaved={() => {
              closeComposer();
              onThreadsChanged();
            }}
          />
        </div>
      );
    }
    return map;
  }, [fileThreads, file, expandedThread, composer, hunks, canAsk, onThreadsChanged, closeComposer]);

  if (file.binary || file.oversized) {
    return (
      <div className="diff-file-block" id={`file-${file.path}`} data-file-path={file.path}>
        <div className="diff-file-head" onClick={() => onSetCollapsed(file.path, !collapsed)}>
          <CollapseToggle collapsed={collapsed} onToggle={() => onSetCollapsed(file.path, !collapsed)} />
          <span className={`status ${statusClass(file)}`}>{file.status.toUpperCase().slice(0, 1)}</span>
          <span className="mono">{file.path}</span>
          {file.updatedSinceViewed && <span className="badge warn">updated</span>}
          <ViewToggle file={file} viewsBusy={viewsBusy} onToggleViewed={onToggleViewed} />
        </div>
        {!collapsed && (
          <div className="placeholder">
            {file.binary ? `Binary file (${file.size} bytes) — diff not shown` : file.oversized ? `File too large (${(file.size / 1024).toFixed(0)} KB) — diff not shown` : 'File unreadable'}
          </div>
        )}
      </div>
    );
  }

  return (
    <div className="diff-file-block" id={`file-${file.path}`} data-file-path={file.path}>
      <div className="diff-file-head" onClick={() => onSetCollapsed(file.path, !collapsed)}>
        <CollapseToggle collapsed={collapsed} onToggle={() => onSetCollapsed(file.path, !collapsed)} />
        <span className={`status ${statusClass(file)}`}>{fileHeader(file).slice(0, 1)}</span>
        <span className="mono">{file.path}</span>
        <span className="faint">+{file.newLines}/−{file.oldLines}</span>
        <span className="faint">{fileThreads.length} thread(s)</span>
        {file.updatedSinceViewed && <span className="badge warn">updated</span>}
        <ViewToggle file={file} viewsBusy={viewsBusy} onToggleViewed={onToggleViewed} />
      </div>
      {!collapsed && (
        <Diff
          diffType={file.status === 'added' || file.status === 'untracked' ? 'add' : file.status === 'deleted' ? 'delete' : 'modify'}
          viewType="unified"
          hunks={hunks as never}
          tokens={tokens as never}
          renderToken={renderToken as never}
          widgets={widgets}
          generateLineClassName={generateLineClassName as never}
          codeEvents={{
            onClick: handleClick as never,
            onMouseDown: handleMouseDown as never,
            onMouseEnter: handleMouseEnter as never,
            onMouseUp: handleMouseUp as never,
          }}
        />
      )}
      {!collapsed && (
        <div style={{ padding: '4px 10px' }}>
          {/* Fallback for expanded threads whose line is no longer in the diff. */}
          {fileThreads
            .filter((t) => expandedThread === t.id && !threadWidgetKey(file, t))
            .map((t) => (
              <ThreadBox key={t.id} t={t} onChanged={onThreadsChanged} canAsk={canAsk} />
            ))}
        </div>
      )}
    </div>
  );
}

// ---- main review view ---------------------------------------------------------
export function Review({
  worktreeId,
  worktree,
  onBack,
  contractEnabled,
}: {
  worktreeId: string;
  worktree?: WorktreeState;
  onBack: () => void;
  contractEnabled: boolean;
}) {
  const [diff, setDiff] = useState<DiffSnapshot | null>(null);
  const [threads, setThreads] = useState<ReviewThread[]>([]);
  const [ops, setOps] = useState<OperationView[]>([]);
  const [base, setBase] = useState(worktree?.base ?? '');
  const [branchSuggestions, setBranchSuggestions] = useState<string[]>([]);
  const [baseErr, setBaseErr] = useState<string | null>(null);
  const [pickerOpen, setPickerOpen] = useState(false);
  const [submitErr, setSubmitErr] = useState<string | null>(null);
  const [submitBusy, setSubmitBusy] = useState(false);
  const [viewsBusy, setViewsBusy] = useState(false);
  const [viewsErr, setViewsErr] = useState<string | null>(null);
  const [detached, setDetached] = useState(false);
  // Session-only collapse overrides, keyed by file path. Collapse is derived
  // from the viewed marker (persisted, GitHub-style) plus this override;
  // overrides reset on reload and on worktree switch.
  const [collapsedOverrides, setCollapsedOverrides] = useState<Record<string, boolean>>({});
  const [routeFilePath, setRouteFilePath] = useState<string | null>(() => routeFileForWorktree(worktreeId));
  const scrollRestoreRef = useRef<ReviewScrollPosition | null>(null);
  const previousDiffRef = useRef<DiffSnapshot | null>(null);
  const previousRouteFileRef = useRef(routeFilePath);

  // attach worktree id for composer (avoids prop drilling)
  useEffect(() => {
    (window as unknown as { __wtId: string }).__wtId = worktreeId;
    setBase(worktree?.base ?? '');
  }, [worktreeId, worktree?.base]);

  // Keep the current file and offset in the URL/session. The URL lets browser
  // refresh and back/forward navigation return to the same review location.
  useEffect(() => {
    const routeFilePath = routeFileForWorktree(worktreeId);
    setRouteFilePath(routeFilePath);
    scrollRestoreRef.current = readReviewScroll(worktreeId);
    previousDiffRef.current = null;
    previousRouteFileRef.current = routeFilePath;
  }, [worktreeId]);

  useEffect(() => {
    const savePosition = () => {
      const blocks = Array.from(document.querySelectorAll<HTMLElement>('.diff-file-block[data-file-path]'));
      const files = blocks.map((block) => ({
        path: block.dataset.filePath ?? '',
        top: block.getBoundingClientRect().top,
      })).filter((file) => file.path);
      const filePath = activeReviewFile(files, REVIEW_HEADER_BOTTOM);
      if (!filePath) return;
      const block = blocks.find((candidate) => candidate.dataset.filePath === filePath);
      if (!block) return;
      const fileTop = block.getBoundingClientRect().top + window.scrollY;
      const position = captureReviewScroll(filePath, fileTop, window.scrollY);
      scrollRestoreRef.current = position;
      try {
        window.sessionStorage.setItem(reviewScrollStorageKey(worktreeId), JSON.stringify(position));
      } catch {
        /* session storage can be unavailable in private browsing */
      }

      const route = parseReviewRoute(window.location.search);
      if (route?.worktreeId === worktreeId && route.filePath !== filePath) {
        const search = reviewSearch(window.location.search, worktreeId, filePath);
        window.history.replaceState(null, '', `${window.location.pathname}${search}`);
      }
    };
    window.addEventListener('scroll', savePosition, { passive: true });
    return () => window.removeEventListener('scroll', savePosition);
  }, [worktreeId]);

  // A diff refresh can change the height of files above the viewport. Restore
  // the saved offset relative to the current file after React renders it.
  useEffect(() => {
    if (!diff) return;
    const diffChanged = previousDiffRef.current !== diff;
    const routeChanged = previousRouteFileRef.current !== routeFilePath;
    previousDiffRef.current = diff;
    previousRouteFileRef.current = routeFilePath;
    if (!diffChanged && !routeChanged) return;

    const frame = window.requestAnimationFrame(() => {
      if (routeChanged) {
        if (!routeFilePath) {
          window.scrollTo({ top: 0, behavior: 'auto' });
          return;
        }
        document.getElementById(`file-${routeFilePath}`)?.scrollIntoView({ behavior: 'auto', block: 'start' });
        return;
      }

      const saved = scrollRestoreRef.current;
      const targetPath = saved?.filePath ?? routeFilePath;
      const block = targetPath ? document.getElementById(`file-${targetPath}`) : null;
      if (saved && saved.filePath === targetPath && block) {
        const fileTop = block.getBoundingClientRect().top + window.scrollY;
        window.scrollTo({ top: restoreReviewScroll(saved, fileTop), behavior: 'auto' });
      } else if (block) {
        block.scrollIntoView({ behavior: 'auto', block: 'start' });
      }
    });
    return () => window.cancelAnimationFrame(frame);
  }, [diff, routeFilePath]);

  useEffect(() => {
    const onPopState = () => {
      const route = parseReviewRoute(window.location.search);
      if (route?.worktreeId === worktreeId) setRouteFilePath(route.filePath);
    };
    window.addEventListener('popstate', onPopState);
    return () => window.removeEventListener('popstate', onPopState);
  }, [worktreeId]);

  // branch suggestions for the base picker
  useEffect(() => {
    api.bases(worktreeId)
      .then((r) => setBranchSuggestions(r.branches))
      .catch(() => undefined);
  }, [worktreeId]);

  const reload = useCallback(() => {
    void Promise.all([
      api.diff(worktreeId).then(setDiff).catch(() => setDiff(null)),
      api.threads(worktreeId).then(setThreads).catch(() => undefined),
      api.ops(worktreeId).then(setOps).catch(() => undefined),
    ]);
  }, [worktreeId]);

  // Review-progress: mark/unmark a file as viewed, then refresh the diff so
  // the merged view state comes back. A file that changed after being marked
  // reads as unviewed again (new updates reopen it).
  const toggleViewed = useCallback(
    async (f: DiffFile) => {
      setViewsBusy(true);
      setViewsErr(null);
      try {
        await api.setFileViewed(worktreeId, f.path, !f.viewed);
        await reload();
      } catch (e) {
        setViewsErr(e instanceof ApiError ? e.message : String(e));
      } finally {
        setViewsBusy(false);
      }
    },
    [worktreeId, reload],
  );

  useEffect(() => {
    reload();
  }, [reload]);

  // Reset session-only collapse overrides when switching worktrees.
  useEffect(() => {
    setCollapsedOverrides({});
  }, [worktreeId]);

  const setCollapsed = useCallback((path: string, collapsed: boolean) => {
    setCollapsedOverrides((prev) => ({ ...prev, [path]: collapsed }));
  }, []);

  const navigateToFile = useCallback((path: string) => {
    const search = reviewSearch(window.location.search, worktreeId, path);
    window.history.pushState(null, '', `${window.location.pathname}${search}`);
    setRouteFilePath(path);
  }, [worktreeId]);

  // live updates
  useEffect(() => {
    const es = new EventSource('/api/events');
    es.onmessage = (ev) => {
      try {
        const msg = JSON.parse(ev.data) as { type: string; worktreeId?: string };
        if (msg.worktreeId && msg.worktreeId !== worktreeId) return;
        if (msg.type === 'diff') {
          void api.diff(worktreeId).then(setDiff).catch(() => undefined);
          void api.threads(worktreeId).then(setThreads).catch(() => undefined);
        }
        if (msg.type === 'op') void api.ops(worktreeId).then(setOps).catch(() => undefined);
      } catch {
        /* ignore */
      }
    };
    return () => es.close();
  }, [worktreeId]);

  useEffect(() => {
    setDetached(
      threads.some(
        (t) => t.needsReview && !(diff?.files.some((f) => f.path === t.filePath) ?? false),
      ),
    );
  }, [threads, diff]);

  const applyBase = async () => {
    setBaseErr(null);
    try {
      await api.setBase(worktreeId, base.trim());
      reload();
    } catch (e) {
      setBaseErr(e instanceof ApiError ? e.message : String(e));
    }
  };

  const submit = async () => {
    setSubmitBusy(true);
    setSubmitErr(null);
    try {
      await api.submit(worktreeId);
      reload();
    } catch (e) {
      setSubmitErr(e instanceof ApiError ? e.message : String(e));
    } finally {
      setSubmitBusy(false);
    }
  };

  const draftCount = threads.filter((t) => t.state === 'draft' && !t.resolved).length;
  const needsReviewCount = threads.filter((t) => t.needsReview).length;
  const submittedUnresolved = threads.filter((t) => t.state === 'submitted' && !t.resolved).length;
  const viewedCount = diff?.files.filter((f) => f.viewed).length ?? 0;
  const canSubmit = contractEnabled && !!worktree?.sessionId && worktree.linkVerified && draftCount > 0 && needsReviewCount === 0;
  const canAsk = contractEnabled && !!worktree?.sessionId && worktree.linkVerified;

  const fileThreadsOf = (f: DiffFile) => threads.filter((t) => t.filePath === f.path);

  return (
    <div className="review-layout">
      <div className="review-sidebar">
        <div className="kv" style={{ flexDirection: 'column', alignItems: 'flex-start', gap: 8 }}>
          <div style={{ display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap' }}>
            <b>Branch</b>
            {worktree?.detached ? (
              <span className="mono detached">detached @ {worktree.head}</span>
            ) : (
              <span className="mono branch">⎇ {worktree?.branch ?? '—'}</span>
            )}
          </div>
          <div style={{ display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap' }}>
            <b>Base branch</b>
            <input
              list={`bases-${worktreeId}`}
              value={base}
              onChange={(e) => setBase(e.target.value)}
              placeholder="main"
              style={{ width: 110 }}
            />
            <datalist id={`bases-${worktreeId}`}>
              {branchSuggestions.map((b) => (
                <option key={b} value={b} />
              ))}
            </datalist>
            <button onClick={() => void applyBase()}>Apply</button>
          </div>
          {baseErr && <div className="error-text">{baseErr}</div>}
          <div className="faint">
            merge-base: <span className="mono">{diff?.mergeBase ? diff.mergeBase.slice(0, 8) : '—'}</span>
            <br />head: <span className="mono">{diff?.head ? diff.head.slice(0, 8) : worktree?.head ?? '—'}</span>
            <br />diff hash: <span className="mono">{diff?.diffHash.slice(0, 12) ?? '—'}</span>
          </div>
          <div style={{ display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap' }}>
            {worktree?.sessionId ? (
              <>
                <span className="badge ok">linked</span>
                <span className="mono" style={{ fontSize: 11 }}>{worktree.sessionId}</span>
                {worktree.linkVerified ? (
                  worktree.linkMode === 'user' ? (
                    <span className="badge warn" title="You confirmed this mapping; Hermes could not prove the workspace">user-confirmed</span>
                  ) : (
                    <span className="badge ok">API-verified</span>
                  )
                ) : (
                  <span className="badge warn">not verified</span>
                )}
                <button onClick={() => setPickerOpen(true)}>Change…</button>
              </>
            ) : (
              <button className="primary" onClick={() => setPickerOpen(true)}>Link Hermes session…</button>
            )}
          </div>
          {worktree?.linkBlockedReason && <div className="faint" style={{ fontSize: 11 }}>blocked: {worktree.linkBlockedReason}</div>}
          {!contractEnabled && <div className="badge bad">Hermes flows blocked (contract gate)</div>}
        </div>

        <hr style={{ border: 'none', borderTop: '1px solid var(--border-soft)', margin: '12px 0' }} />

        <div className="faint" style={{ fontSize: 11, marginBottom: 6 }}>
          FILES ({diff?.files.length ?? 0}) · {viewedCount} viewed
        </div>
        {viewsErr && <div className="error-text" style={{ fontSize: 11, marginBottom: 4 }}>{viewsErr}</div>}
        {diff?.files.map((f) => (
          <div
            key={f.path}
            className={`file-list-item${f.viewed ? ' viewed' : ''}`}
            onClick={() => {
              setCollapsed(f.path, false); // expand so the scroll target is visible
              navigateToFile(f.path);
            }}
          >
            <span style={{ display: 'flex', alignItems: 'center', gap: 6, minWidth: 0 }}>
              <button
                className="view-toggle"
                title={f.viewed ? 'Mark as not viewed' : 'Mark as viewed (reopens on new updates)'}
                disabled={viewsBusy}
                onClick={(e) => {
                  e.stopPropagation();
                  void toggleViewed(f);
                }}
              >
                {f.viewed ? '✓' : '○'}
              </button>
              <span className={`status ${statusClass(f)}`}>{fileHeader(f).slice(0, 1)}</span>{' '}
              <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{f.path}</span>
            </span>
            <span style={{ display: 'flex', gap: 6, alignItems: 'center', flex: 'none' }}>
              {f.updatedSinceViewed && <span className="badge warn" title="New updates since you marked it viewed">updated</span>}
              {fileThreadsOf(f).length > 0 && <span className="count">{fileThreadsOf(f).length}💬</span>}
            </span>
          </div>
        ))}
        {diff === null && <div className="faint" style={{ fontSize: 12 }}>No diff. Select a base ref.</div>}

        <hr style={{ border: 'none', borderTop: '1px solid var(--border-soft)', margin: '12px 0' }} />

        <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
          <div className="kv">
            <span>drafts <b>{draftCount}</b></span>
            <span>need review <b>{needsReviewCount}</b></span>
            <span>submitted <b>{submittedUnresolved}</b></span>
          </div>
          <AskButton kind="worktree" target={worktreeId} label="Ask Hermes about this worktree" onDone={reload} disabled={!canAsk} />
          <button
            className="primary"
            disabled={!canSubmit || submitBusy}
            onClick={() => void submit()}
            title={!canSubmit ? 'Requires: contract ok, verified link, eligible drafts, no needs-review threads' : ''}
          >
            {submitBusy ? 'Submitting…' : `Submit review (${draftCount})`}
          </button>
          {submitErr && <div className="error-text">{submitErr}</div>}
          {!canSubmit && worktree?.sessionId && (
            <div className="faint" style={{ fontSize: 11 }}>
              {needsReviewCount > 0 ? `${needsReviewCount} thread(s) need review — submission blocked` : draftCount === 0 ? 'No eligible drafts' : worktree.linkVerified ? '' : 'Link not verified'}
            </div>
          )}
        </div>
      </div>

      <div className="review-main">
        <div className="toolbar" style={{ padding: '2px 0 10px' }}>
          <span className="mono branch">⎇ {worktree?.branch ?? (worktree?.detached ? `detached @ ${worktree.head}` : '—')}</span>
          <span className="faint">→</span>
          <span className="mono" style={{ color: 'var(--accent)' }}>base {base || '—'}</span>
          {diff?.mergeBase && (
            <span className="faint">
              · merge-base <span className="mono">{diff.mergeBase.slice(0, 8)}</span>
            </span>
          )}
          <span className="faint">
            · head <span className="mono">{diff?.head ? diff.head.slice(0, 8) : worktree?.head ?? '—'}</span>
          </span>
          {!base && <span className="badge warn">no base selected — pick one to compute the diff</span>}
        </div>
        {detached && (
          <div className="notice warn">
            Some threads reference files no longer in the diff. They are marked needs review and block submission.
          </div>
        )}
        {diff === null ? (
          <div className="empty">Select a base ref to compute the diff.</div>
        ) : diff.files.length === 0 ? (
          <div className="empty">Working tree matches the merge base — no changes.</div>
        ) : (
          diff.files.map((f) => (
            <DiffBlock
              key={f.path}
              file={f}
              threads={threads}
              onThreadsChanged={reload}
              canAsk={canAsk}
              onToggleViewed={toggleViewed}
              viewsBusy={viewsBusy}
              collapsed={collapsedOverrides[f.path] ?? !!f.viewed}
              onSetCollapsed={setCollapsed}
            />
          ))
        )}

        <div style={{ margin: '16px 4px' }}>
          <h3 style={{ fontSize: 13, margin: '0 0 6px' }}>Hermes operations</h3>
          {ops.length === 0 && <div className="faint" style={{ fontSize: 12 }}>No clarification or review batches yet.</div>}
          {ops.map((op) => (
            <div key={op.id} className={`op-item ${op.state === 'streaming' ? 'streaming' : ''}`}>
              <div className="head">
                <span className="badge dim">{op.kind}</span>
                <span className={`badge ${op.state === 'complete' ? 'ok' : op.state === 'uncertain' ? 'warn' : op.state === 'not_sent' ? 'bad' : 'info'}`}>
                  {op.state}
                </span>
                <span className="mono" style={{ fontSize: 11 }}>{op.id}</span>
                {op.delivered === 'confirmed' && <span className="badge ok">delivered</span>}
                {op.delivered === 'unconfirmed' && <span className="badge warn">delivery not confirmed</span>}
                {op.statusCode !== null && <span className="badge bad">HTTP {op.statusCode}</span>}
              </div>
              {op.error && <div className="error-text">{op.error}</div>}
              {op.state === 'streaming' && <div className="faint"><span className="spin" /> streaming…</div>}
              {op.replyText && <div className="reply">{op.replyText}</div>}
              {(op.state === 'uncertain' || op.state === 'not_sent' || op.state === 'error') && (
                <div style={{ marginTop: 6, display: 'flex', gap: 6, alignItems: 'center' }}>
                  <button onClick={() => void api.retry(op.id).then(reload)}>
                    {op.state === 'uncertain' ? 'Retry (I confirm it was not delivered)' : 'Retry'}
                  </button>
                  {op.state === 'uncertain' && (
                    <span className="faint" style={{ fontSize: 11 }}>
                      Reconciliation searched the session messages for the marker. Retrying sends the same marker — never resends automatically.
                    </span>
                  )}
                </div>
              )}
            </div>
          ))}
        </div>
      </div>

      {pickerOpen && (
        <SessionPicker
          worktreeId={worktreeId}
          currentSession={worktree?.sessionId ?? null}
          onPicked={reload}
          onClose={() => setPickerOpen(false)}
        />
      )}
    </div>
  );
}
