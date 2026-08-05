# hermes-review — project conventions

Read-only local review bridge for Hermes-managed git worktrees.
Runtime: Bun 1.3.10. No Node, no Express, no Vite, no cloud backend.

## Verification (run before any commit)

- `bun run test` — the unit suite must pass
- `bunx tsc --noEmit -p tsconfig.json` — must be clean
- `bun run build` — the client must build

## Commit conventions (MANDATORY)

Every commit is one logic unit of work. Stage only the files that belong to
that unit. The message is a single subject line:

    <prefix>: <lowercase imperative summary>

Max 72 characters. No trailing period.

Allowed prefixes: `chore`, `feat`, `fix`, `test`, `docs`, `refactor`, `perf`,
`build`, `ci`, `revert`.

Examples:

- `feat: sqlite store for worktrees, threads, and operations`
- `fix: unwrap session detail envelope in hermes client`
- `test: cover porcelain v2 rename parsing`

Never mix unrelated changes in one commit. Never commit generated output
(`dist/`, `node_modules/`) — both are gitignored. Never use
`git commit --no-verify` for project code.

## Enforced mechanically

The repo's `commit-msg` hook (`scripts/hooks/commit-msg`) rejects messages
that violate the format. Install it once per clone:

    git config core.hooksPath scripts/hooks

A rejected message means fix the message, not bypass the hook.
