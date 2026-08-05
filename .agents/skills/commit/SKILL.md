---
name: commit
description: "MANDATORY for ALL git commits in hermes-review (pr-differ). this skill MUST be invoked before running `git commit` — never commit without it. triggers: /commit, 'commit this', 'commit', 'let's commit', 'save this', or any intent to create a git commit. covers commit message format (conventional prefixes, one logic unit per commit) and staging. enforced by the commit-msg hook."
---

# commit

every commit is one logic unit of work.

## format

`<prefix>: <lowercase imperative summary>` — single subject line, max 72 chars, no trailing period.

## allowed prefixes

chore, feat, fix, test, docs, refactor, perf, build, ci, revert

## rules

1. stage only the files that belong to the unit (`git add <paths>`, never `git add -A` when unrelated files are dirty)
2. write the message with an allowed prefix
3. run `bun run test` and `bunx tsc --noEmit -p tsconfig.json` before committing
4. never use `--no-verify`
5. the commit-msg hook enforces the format — a rejected message means fix the message, not bypass the hook

## examples

- `feat: sqlite store for worktrees, threads, and operations`
- `fix: unwrap session detail envelope in hermes client`
- `test: cover porcelain v2 rename parsing`
