# hermes-review

A local, read-only, GitHub-style review bridge for Hermes-managed Git worktrees.
Review agent work before a draft PR exists: see every worktree, leave inline
draft comments, ask the linked Hermes session for clarification, and submit
one structured review batch per worktree — all before the normal draft-PR
workflow starts.

The bridge never writes code. Hermes remains the only code writer.

## Runtime

- Bun (pinned: `>=1.3.10`, developed against 1.3.10)
- Package manager: Bun. Lockfile: `bun.lock`.
- Loopback server: `Bun.serve`. Git subprocesses: `Bun.spawn` (argument
  arrays, no shell). Persistence: `bun:sqlite`. Client build: Bun's bundler.
- Client: React 18 + `react-diff-view` + `refractor`.
- No Node runtime, no Express, no Vite, no cloud, no database server.

## Quick start

```bash
bun install --frozen-lockfile

# From inside the repository you want to review:
bun run start -- --repo "$PWD" --host 127.0.0.1 --port 47831

# Development (verbose logging + watch):
bun run dev -- --repo "$PWD" --host 127.0.0.1 --port 47831
```

Open http://127.0.0.1:47831

Only loopback hosts are accepted (`127.0.0.1`, `::1`, `localhost`). Any other
host value is rejected at launch.

## Hermes setup prerequisites (separate, explicit step)

The bridge does not modify Hermes configuration. To enable message flows:

1. Enable the Hermes API server and generate a key in `~/.hermes/.env`:
   ```
   API_SERVER_ENABLED=true
   API_SERVER_KEY=<generated-key>
   ```
   Keep CORS disabled (do not set `API_SERVER_CORS_ORIGINS`).
2. Restart the gateway explicitly: `hermes gateway` — it binds
   `http://127.0.0.1:8642`.
3. Supply the key to the Bun process outside the repository:
   ```bash
   API_SERVER_KEY=<generated-key> bun run start -- --repo "$PWD" --host 127.0.0.1 --port 47831
   ```
   or store it in the macOS keychain:
   ```bash
   security add-generic-password -s hermes-review -a api-server-key -w <generated-key>
   ```

When Hermes is disabled, authentication fails, or the contract gate fails,
the bridge shows a blocked setup screen. Local review (diffs, drafts,
threads) still works.

## Process boundaries

1. **Browser client** — renders worktrees, diffs, comments, streams. Calls
   only the same-origin Bun server. Never receives the Hermes bearer key.
   No filesystem, Git, or Hermes access.
2. **Bun host process** — owns `Bun.serve`, the React client, local
   JSON/event endpoints, read-only Git, SQLite review state, filesystem
   watchers, and the Hermes bearer key. Calls Hermes HTTP/SSE. Performs no
   Git or repository writes.
3. **Hermes gateway** — runs separately on loopback, authenticates with
   `API_SERVER_KEY`, receives clarification and review turns, and is the
   only process allowed to modify code.

## Worktree-to-session routing

- Worktree identity = (common git dir, worktree git dir). Branch names are
  never identity.
- One worktree links to one Hermes session; one session links to one
  worktree. The mapping is explicit, survives restarts, and is unaffected by
  branch changes.
- A moved worktree requires explicit path confirmation.
- Relinking is blocked while a clarification or review batch is in flight.
- Unlinked worktrees support local review; Ask Hermes and Submit review stay
  disabled.
- Conversation is addressed only by `session_id`. No `run_id`,
  `task_id`, or `X-Hermes-Session-Key` is used as a task address.

## Phase 0 contract gate

Before any message flow is enabled, the bridge verifies that the Hermes
Sessions API can prove the effective worktree of a linked session:

- `GET /v1/capabilities` — advertised surface (`session_*` features and
  `endpoints.session_*`).
- `GET /api/sessions` — paginated listing; session records inspected for
  `cwd` / `git_repo_root` / `workspace` fields.
- Link-time verification — the session's workspace must match the worktree
  path (realpath-normalized).

Documented gaps of the installed API (detected at runtime, surfaced in the
UI):

- Session responses omit `cwd` / `git_repo_root`.
- Session listing cannot filter or verify by workspace.
- Session chat accepts a `session_id` without proving its effective
  worktree.
- `/chat/stream` reports only the turn created by that request; there is no
  general event stream for work started through Desktop or another surface.

When a gap is detected, message flows stay disabled and the UI shows the
minimal official API change required (sanitized effective workspace in
session responses, workspace-bound chat, `/v1/capabilities` advertisement,
authenticated session-status/event endpoint). No workaround uses internal
WebSockets, private databases, Desktop state, or prompt-only path
instructions.

## Review model

- Per worktree: explicit base ref → merge-base vs HEAD → diff of the
  merge-base tree against the current working tree (committed + staged +
  unstaged tracked changes), plus untracked text files as new-file diffs.
- Renames keep Git metadata; binary and oversized files render as safe
  placeholders.
- Diff snapshots record HEAD, base, merge base, diff hash, file hashes, and
  hunk hashes.
- Inline draft threads anchor by hunk hash + exact context. After a refresh:
  unchanged hunk + unique context → preserved (line updated if the hunk
  moved); changed/ambiguous context → `needs review`. Threads never move by
  line-number proximity alone.
- Thread lifecycle: `draft -> submitted -> resolved`, with `needs review`
  as a blocking branch. A submitted thread stays unresolved until resolved.
- Submit review creates an immutable, worktree-scoped batch addressed to the
  captured linked session, with the `local-review-batch:<uuid>` marker.
  Clarifications use `local-review-question:<uuid>` markers. One bridge-owned
  turn per linked session; different sessions stream in parallel.
- Connection loss → operation marked `uncertain`, reconciled via
  `GET /api/sessions/{id}/messages` searching for the exact marker. Never
  resent automatically; retry requires explicit user confirmation. Clear
  HTTP rejections (401/404/409/429) are `not sent`, never `uncertain`.

## Live refresh

- Watchers on worktree roots (debounced 250 ms), one active diff calculation
  per worktree, stale results replaced, results discarded and recomputed once
  if files change during calculation.
- Worktree add/remove/move detected via the git worktree admin area watcher
  plus a low-frequency 30 s `git worktree list` poll; a slow recovery rescan runs every 5 min.
- Refreshes on startup, manual refresh, window focus, and after a completed
  Hermes turn. No remotes are ever fetched.

## Security

- Bun and Hermes bind only to loopback; non-loopback launch arguments are
  rejected.
- Hermes CORS stays disabled; the bearer key lives only in the Bun process.
- Same-origin checks and a per-launch CSRF token protect all mutating routes.
- Local data lives in the OS application-data directory with owner-only
  permissions (`~/Library/Application Support/hermes-review/` on macOS,
  override with `HERMES_REVIEW_DATA_DIR`).
- Repository paths are accepted only through Git worktree discovery; file
  reads are validated for containment.
- Git runs through `Bun.spawn` with an allowlisted verb set and no shell:
  no fetch, checkout, commit, reset, clean, patch, or file write.
- Bearer tokens and authorization headers are never logged.

## Data

`bun:sqlite` in the OS application-data directory: repository identity,
worktree identity/path/branch/base, explicit session mappings, diff
snapshots, threads and messages, clarification operations, immutable review
batches, delivery and reconciliation state, final Hermes replies. High-volume
SSE token deltas are not persisted. The Hermes key is never stored in
SQLite.

## Layout

```
src/cli.ts            entry point, args, loopback validation
src/config.ts         env, data dir, key source (env/keychain)
src/security.ts       CSRF, same-origin, path containment
src/git.ts            allowlisted Bun.spawn git wrapper (read-only)
src/worktrees.ts      discovery, identity, porcelain-v2 status
src/diff.ts           diff model, hunk hashing, untracked/binary handling
src/db.ts             bun:sqlite schema and queries
src/hermes/client.ts  Hermes HTTP + SSE client (bearer auth)
src/hermes/contract.ts  Phase 0 contract gate
src/coordinator.ts    per-worktree state machines, watchers, anchoring
src/flows.ts          clarify + submit + reconciliation
src/server.ts         Bun.serve routes, SSE, rescan orchestration
src/shared.ts         shared types (server + client)
client/               React client (dashboard, review, session picker)
scripts/build-client.ts  Bun bundler build
test/mock-hermes.ts   mock Hermes API server for end-to-end tests
```

## Testing

The end-to-end suite uses a scratch repository and a mock Hermes gateway:

```bash
bun test                       # unit-level checks
/tmp/make-scratch.sh           # rebuild the scratch repo (test fixture)
bun test/mock-hermes.ts --port 8642
API_SERVER_KEY=test-secret-key HERMES_REVIEW_DATA_DIR=/tmp/prd-e2e \
  bun run start -- --repo /tmp/prd-test/main --host 127.0.0.1 --port 47832
```

The mock supports `--no-workspace` (contract-gap path), `--drop-after N`
(connection-loss reconciliation), `--reject STATUS` (HTTP error mapping),
`--word-delay N` (busy-lock testing).

## Commit conventions

Every commit is one logic unit of work with a single-line message:
`<prefix>: <lowercase imperative summary>` (max 72 chars). Allowed prefixes:
`chore`, `feat`, `fix`, `test`, `docs`, `refactor`, `perf`, `build`, `ci`,
`revert`. Full rules in `AGENTS.md`.

The `commit-msg` hook enforces the format. Install it once per clone:

    git config core.hooksPath scripts/hooks

## Deferred (out of scope for the MVP)

Draft PR creation, GitHub authentication and comment sync, applying code
suggestions, editing repository files, automatic session creation or
inference, remote access, multi-user collaboration, multiple repositories at
once, semantic diffing, cloud hosting/persistence.
