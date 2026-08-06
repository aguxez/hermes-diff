// Shared types between the Bun host process and the React client.

export type ContractStatus = 'ok' | 'blocked' | 'degraded' | 'unchecked';

export interface ContractCheck {
  id: string;
  label: string;
  ok: boolean;
  detail: string;
}

export interface ContractGap {
  id: 'workspace_proof' | 'workspace_filter' | 'external_live_status';
  title: string;
  description: string;
  api_change: string;
}

export interface ContractResult {
  status: ContractStatus;
  checkedAt: number | null;
  hermesReachable: boolean;
  authOk: boolean;
  capabilities: Record<string, unknown> | null;
  checks: ContractCheck[];
  gap: ContractGap | null;
  messageFlowsEnabled: boolean;
}

export interface WorktreeState {
  id: string;
  repoId: number;
  path: string;
  available: boolean;
  moved: boolean;
  pathConfirmationRequired: boolean;
  branch: string | null;
  detached: boolean;
  head: string | null;
  locked: boolean;
  prunable: boolean;
  base: string | null;
  baseResolved: boolean;
  mergeBase: string | null;
  ahead: number | null;
  behind: number | null;
  dirtyStaged: number;
  dirtyUnstaged: number;
  dirtyUntracked: number;
  binaryFiles: number;
  changedFiles: number;
  viewedFiles: number;
  unviewedFiles: number;
  addedLines: number;
  deletedLines: number;
  diffHash: string | null;
  lastRefresh: number | null;
  sessionId: string | null;
  sessionTitle: string | null;
  linkVerified: boolean;
  linkMode: 'api' | 'user' | null;
  linkBlockedReason: string | null;
  relinkLocked: boolean;
  bridgeState: BridgeState;
  threadCounts: { draft: number; submitted: number; resolved: number; needsReview: number };
  readyForDraftPR: boolean;
  readyReason: string | null;
  errors: string[];
}

export type BridgeState =
  | 'unlinked'
  | 'idle'
  | 'sending'
  | 'streaming'
  | 'reconciling'
  | 'complete'
  | 'uncertain'
  | 'error';

export interface RepoState {
  commonDir: string;
  lastPath: string;
  valid: boolean;
  error: string | null;
}

export interface DashboardState {
  repo: RepoState | null;
  worktrees: WorktreeState[];
  contract: ContractResult;
  setup: SetupInfo;
  serverTime: number;
  csrfToken: string;
}

export interface SetupInfo {
  apiUrl: string;
  keyPresent: boolean;
  keySource: string | null;
  dataDir: string;
  version: string;
}

export interface DiffLine {
  type: 'add' | 'del' | 'ctx';
  oldLine: number | null;
  newLine: number | null;
  content: string;
}

export interface DiffHunk {
  header: string;
  oldStart: number;
  oldLines: number;
  newStart: number;
  newLines: number;
  hash: string;
  lines: DiffLine[];
}

export interface DiffFile {
  path: string;
  oldPath: string | null;
  status: 'added' | 'deleted' | 'modified' | 'renamed' | 'untracked';
  renameScore: number | null;
  binary: boolean;
  oversized: boolean;
  size: number;
  lang: string | null;
  fileHash: string;
  oldLines: number;
  newLines: number;
  hunks: DiffHunk[];
  // Merge-base content for whole-document highlighting: without it the
  // client tokenizes only the hunk slice and fenced code blocks flip
  // between highlighted and broken as hunk coverage changes.
  oldSource?: string;
  // Review-progress view state, filled by the server from the worktree's
  // file_views store (absent in stored snapshots). `viewed` is true only
  // while the file's diff content is unchanged since it was marked; new
  // updates reopen the file.
  viewed?: boolean;
  updatedSinceViewed?: boolean;
}

export interface DiffSnapshot {
  worktreeId: string;
  head: string | null;
  base: string | null;
  mergeBase: string | null;
  diffHash: string;
  computedAt: number;
  files: DiffFile[];
}

export type ThreadState = 'draft' | 'submitted';

export interface ThreadMessage {
  id: number;
  role: 'user' | 'hermes';
  body: string;
  createdAt: number;
}

export interface ReviewThread {
  id: string;
  worktreeId: string;
  filePath: string;
  anchorFilePath: string;
  side: 'old' | 'new';
  originalLine: number;
  currentLine: number | null;
  endLine: number | null;
  hunkHeader: string | null;
  hunkHash: string | null;
  contextBefore: string[];
  contextAfter: string[];
  selectedLines: string[];
  diffHash: string | null;
  fileHash: string | null;
  state: ThreadState;
  needsReview: boolean;
  resolved: boolean;
  anchorNote: string | null;
  createdAt: number;
  updatedAt: number;
  messages: ThreadMessage[];
  opId: string | null;
}

export type OperationKind = 'clarify' | 'submit';
export type OperationState =
  | 'sending'
  | 'streaming'
  | 'reconciling'
  | 'complete'
  | 'uncertain'
  | 'error'
  | 'not_sent';

export interface HermesSessionSummary {
  id: string;
  title: string | null;
  source: string | null;
  lastActive: number | null;
  workspace: string | null;
  hasWorkspaceProof: boolean;
}

export interface OperationView {
  id: string;
  worktreeId: string;
  threadId: string | null;
  kind: OperationKind;
  sessionId: string;
  state: OperationState;
  statusCode: number | null;
  error: string | null;
  createdAt: number;
  updatedAt: number;
  replyText: string | null;
  marker: string;
  delivered: 'unknown' | 'confirmed' | 'unconfirmed';
}

export interface HermesTurnEvent {
  type: 'delta' | 'tool' | 'terminal';
  text?: string;
  tool?: string;
}
