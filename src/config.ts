// Process-level configuration: CLI args, env, data dir, Hermes key source.
// The Hermes bearer key lives ONLY in this process. It is never serialized
// into SQLite, never sent to the browser, and never logged.

import { mkdirSync, chmodSync, existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { Logger } from './util';

export const APP_NAME = 'hermes-review';
export const DEFAULT_PORT = 47831;
export const DEFAULT_HERMES_API_URL = 'http://127.0.0.1:8642';
export const APP_VERSION = '0.1.0';

export interface CliArgs {
  repo: string;
  host: string;
  port: number;
  dev: boolean;
  help: boolean;
}

export function parseArgs(argv: string[]): CliArgs {
  const args: CliArgs = {
    repo: process.cwd(),
    host: '127.0.0.1',
    port: DEFAULT_PORT,
    dev: false,
    help: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    switch (a) {
      case '--repo':
        args.repo = argv[++i] ?? '';
        break;
      case '--host':
        args.host = argv[++i] ?? '';
        break;
      case '--port':
        args.port = Number(argv[++i] ?? '');
        break;
      case '--dev':
        args.dev = true;
        break;
      case '-h':
      case '--help':
        args.help = true;
        break;
      default:
        throw new Error(`Unknown argument: ${a}`);
    }
  }
  if (!Number.isInteger(args.port) || args.port < 1 || args.port > 65535) {
    throw new Error(`Invalid port: ${args.port}`);
  }
  if (!args.repo) throw new Error('--repo requires a path');
  return args;
}

export function usage(): string {
  return [
    'hermes-review — local worktree review bridge',
    '',
    'Usage:',
    '  bun run start -- --repo <path> [--host 127.0.0.1] [--port 47831] [--dev]',
    '',
    '  --repo   Path to any worktree of the repository to review (default: cwd).',
    '  --host   Loopback bind address only. Values other than 127.0.0.1, ::1 or localhost are rejected.',
    '  --port   Loopback port (default 47831).',
    '  --dev    Verbose logging.',
    '',
    'Environment:',
    '  API_SERVER_KEY      Hermes API server bearer key (or macOS keychain:',
    '                      security find-generic-password -s hermes-review -a api-server-key -w).',
    '  HERMES_API_URL      Hermes API server base URL (default http://127.0.0.1:8642).',
    '  HERMES_REVIEW_DATA_DIR  Override the local data directory.',
    '',
  ].join('\n');
}

// Accept only loopback addresses. Return the normalized bind host.
export function normalizeLoopbackHost(host: string): string {
  const h = host.trim().toLowerCase();
  if (h === '127.0.0.1' || h === 'localhost' || h === 'localhost.localdomain') return '127.0.0.1';
  if (h === '::1' || h === '[::1]') return '::1';
  throw new Error(
    `Refusing to bind to "${host}": only loopback hosts are allowed (127.0.0.1, ::1, localhost).`,
  );
}

export function dataDir(env: NodeJS.ProcessEnv): string {
  if (env.HERMES_REVIEW_DATA_DIR) return env.HERMES_REVIEW_DATA_DIR;
  const base =
    process.platform === 'darwin'
      ? join(homedir(), 'Library', 'Application Support')
      : process.platform === 'win32'
        ? join(env.LOCALAPPDATA ?? homedir(), APP_NAME)
        : join(env.XDG_DATA_HOME ?? join(homedir(), '.local', 'share'), APP_NAME);
  return join(base, APP_NAME);
}

export function ensureDataDir(dir: string): void {
  mkdirSync(dir, { recursive: true });
  try {
    chmodSync(dir, 0o700);
  } catch {
    /* best effort on platforms without chmod */
  }
}

function readKeychain(label: string, account: string): string | null {
  return new Promise<string | null>((resolve) => {
    const p = spawn('security', ['find-generic-password', '-s', label, '-a', account, '-w'], {
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    let out = '';
    p.stdout.on('data', (d) => (out += d.toString()));
    p.on('error', () => resolve(null));
    p.on('close', (code) => {
      resolve(code === 0 ? out.trim() || null : null);
    });
  }) as unknown as string | null;
}

export interface KeyInfo {
  present: boolean;
  source: string | null;
  value: string | null;
}

export async function resolveApiKey(env: NodeJS.ProcessEnv, logger: Logger): Promise<KeyInfo> {
  const envKey = env.API_SERVER_KEY;
  if (envKey && envKey.length > 0) {
    logger.debug('Hermes key source: environment variable API_SERVER_KEY');
    return { present: true, source: 'env:API_SERVER_KEY', value: envKey };
  }
  try {
    const kc = await readKeychain(APP_NAME, 'api-server-key');
    if (kc) {
      logger.debug('Hermes key source: macOS keychain (hermes-review / api-server-key)');
      return { present: true, source: 'keychain:hermes-review/api-server-key', value: kc };
    }
  } catch {
    /* keychain lookup failed; treat as absent */
  }
  return { present: false, source: null, value: null };
}

export function hermesApiUrl(env: NodeJS.ProcessEnv): string {
  const u = env.HERMES_API_URL?.trim();
  if (!u) return DEFAULT_HERMES_API_URL;
  let url: URL;
  try {
    url = new URL(u);
  } catch {
    throw new Error(`Invalid HERMES_API_URL: ${u}`);
  }
  const host = url.hostname.toLowerCase();
  if (host !== '127.0.0.1' && host !== '::1' && host !== 'localhost' && host !== '[::1]') {
    throw new Error(`HERMES_API_URL must point at loopback, got: ${u}`);
  }
  return url.toString().replace(/\/$/, '');
}

export function ensureDbFilePerms(dbPath: string): void {
  if (existsSync(dbPath)) {
    try {
      chmodSync(dbPath, 0o600);
    } catch {
      /* best effort */
    }
  }
}
