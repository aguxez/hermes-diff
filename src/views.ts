// Review-progress view state for diff files. A file is "viewed" only while
// its diff content is unchanged since the reviewer marked it. New updates
// (a different fileHash) automatically reopen the file: it shows up as
// unviewed again. Pure functions, unit-testable without a database.

import type { DiffFile } from './shared';

export interface FileViewState {
  viewed: boolean;
  /** The file was marked viewed before, but its diff content changed since. */
  updatedSinceViewed: boolean;
}

// `seenHash` is the file's diff hash at the moment it was marked viewed
// (undefined = never marked).
export function fileViewState(seenHash: string | undefined, fileHash: string): FileViewState {
  if (seenHash === undefined) return { viewed: false, updatedSinceViewed: false };
  return { viewed: seenHash === fileHash, updatedSinceViewed: seenHash !== fileHash };
}

// Fill the optional view fields on each diff file in place. The server calls
// this on a copy of the snapshot before sending it to the client.
export function applyFileViews(files: DiffFile[], views: Map<string, string>): DiffFile[] {
  for (const f of files) {
    const st = fileViewState(views.get(f.path), f.fileHash);
    f.viewed = st.viewed;
    f.updatedSinceViewed = st.updatedSinceViewed;
  }
  return files;
}
