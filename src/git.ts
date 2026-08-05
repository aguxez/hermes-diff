// Git subprocess layer. Every git invocation goes through `git()`:
//   - Bun.spawn with argument arrays, no shell.
//   - Verb allowlist (the bridge never fetches, checks out, commits, resets,
//     cleans, patches, or writes).
//   - Timeouts, no pager, no terminal prompts.
//   - Never interpolates user-controlled text into a command line.

import { Logger } from './util';

export const ALLOWED_GIT_VERBS = new Set([
  'rev-parse',
  'worktree',
  'status',
  'merge-base',
  'rev-list',
  'diff',
  'diff-index',
  'ls-files',
  'symbolic-ref',
  'show-ref',
  'for-each-ref',
  'cat-file',
  'hash-object',
  'config',
  'check-ignore',
  'ls-tree',
]);

export class GitError extends Error {
  constructor(
    message: string,
    public readonly code: number,
    public readonly stderr: string,
  ) {
    super(message);
  }
}

export interface GitResult {
  code: number;
  stdout: string;
  stderr: string;
}

export interface GitOptions {
  cwd?: string;
  timeoutMs?: number;
  allowFail?: boolean;
  binary?: boolean;
}

const DEFAULT_TIMEOUT = 30_000;

export async function git(
  args: string[],
  opts: GitOptions = {},
  logger?: Logger,
): Promise<GitResult> {
  if (args.length === 0) throw new Error('git: empty args');
  const verb = args[0];
  if (!ALLOWED_GIT_VERBS.has(verb)) {
    throw new Error(`git: verb not allowed: ${verb}`);
  }
  for (const a of args) {
    if (a.includes('\0')) throw new Error('git: NUL byte in argument rejected');
  }

  const env: Record<string, string | undefined> = {
    ...process.env,
    GIT_TERMINAL_PROMPT: '0',
    GIT_PAGER: 'cat',
    LC_ALL: 'C',
    GIT_OPTIONAL_LOCKS: '0',
  };
  delete env.GIT_CONFIG_COUNT; // never inherit odd config injection

  const proc = Bun.spawn(['git', '--no-pager', ...args], {
    cwd: opts.cwd,
    stdout: 'pipe',
    stderr: 'pipe',
    stdin: 'ignore',
    env,
  });

  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT;
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    proc.kill();
  }, timeoutMs);
  timer.unref?.();

  const [stdoutBuf, stderrBuf] = await Promise.all([
    new Response(proc.stdout).arrayBuffer(),
    new Response(proc.stderr).arrayBuffer(),
  ]);
  const code = await proc.exited;
  clearTimeout(timer);

  const stdout = opts.binary
    ? (stdoutBuf as unknown as string)
    : new TextDecoder().decode(stdoutBuf);
  const stderr = new TextDecoder().decode(stderrBuf);

  if (timedOut) {
    throw new GitError(`git ${verb} timed out after ${timeoutMs}ms`, 124, stderr);
  }
  if (code !== 0 && !opts.allowFail) {
    const msg = `git ${args.slice(0, 4).join(' ')}... failed (${code})`;
    logger?.debug(msg);
    throw new GitError(msg, code, stderr);
  }
  return { code, stdout, stderr };
}
