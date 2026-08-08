export interface ReviewRoute {
  worktreeId: string;
  filePath: string | null;
}

export interface ReviewScrollPosition {
  filePath: string;
  offset: number;
}

export interface ReviewFilePosition {
  path: string;
  top: number;
}

export function parseReviewRoute(search: string): ReviewRoute | null {
  const params = new URLSearchParams(search.startsWith('?') ? search.slice(1) : search);
  const worktreeId = params.get('review');
  if (!worktreeId) return null;
  return { worktreeId, filePath: params.get('file') };
}

export function reviewSearch(search: string, worktreeId: string | null, filePath: string | null): string {
  const params = new URLSearchParams(search.startsWith('?') ? search.slice(1) : search);
  if (worktreeId) params.set('review', worktreeId);
  else params.delete('review');
  if (filePath) params.set('file', filePath);
  else params.delete('file');
  const next = params.toString();
  return next ? `?${next}` : '';
}

export function activeReviewFile(files: readonly ReviewFilePosition[], headerBottom: number): string | null {
  let active: string | null = null;
  for (const file of files) {
    if (file.top > headerBottom) break;
    active = file.path;
  }
  return active ?? files[0]?.path ?? null;
}

export function captureReviewScroll(filePath: string, fileTop: number, scrollY: number): ReviewScrollPosition {
  return { filePath, offset: scrollY - fileTop };
}

export function restoreReviewScroll(position: ReviewScrollPosition, fileTop: number): number {
  return Math.max(0, fileTop + position.offset);
}

export function reviewScrollStorageKey(worktreeId: string): string {
  return `hermes-review-scroll:${worktreeId}`;
}
