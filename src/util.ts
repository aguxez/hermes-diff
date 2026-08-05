// Small shared helpers for the Bun host process.

import { createHash } from 'node:crypto';

export function sha256Hex(input: string | Uint8Array): string {
  return createHash('sha256').update(input).digest('hex');
}

export function now(): number {
  return Math.floor(Date.now() / 1000);
}

export function uuid(): string {
  return crypto.randomUUID();
}

export function shortId(s: string, n = 12): string {
  return s.length > n ? s.slice(0, n) : s;
}

export function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

export function firstString(...vals: unknown[]): string | null {
  for (const v of vals) {
    if (typeof v === 'string' && v.length > 0) return v;
  }
  return null;
}

export function pickString(obj: unknown, ...keys: string[]): string | null {
  if (!isPlainObject(obj)) return null;
  for (const k of keys) {
    if (typeof obj[k] === 'string') return obj[k] as string;
  }
  return null;
}

export function debounce<A extends unknown[]>(fn: (...args: A) => void, ms: number) {
  let t: ReturnType<typeof setTimeout> | null = null;
  return (...args: A) => {
    if (t) clearTimeout(t);
    t = setTimeout(() => {
      t = null;
      fn(...args);
    }, ms);
  };
}

const REDACTION_PLACEHOLDER = '***REDACTED***';

export class Logger {
  dev: boolean;
  private redactValues: string[] = [];
  constructor(dev: boolean) {
    this.dev = dev;
  }

  setRedactValues(values: string[]) {
    this.redactValues = values.filter((v) => v && v.length >= 6);
  }

  redact(s: string): string {
    let out = s;
    for (const v of this.redactValues) {
      out = out.split(v).join(REDACTION_PLACEHOLDER);
    }
    // Also scrub common Authorization header shapes.
    out = out.replace(/Authorization:\s*Bearer\s+\S+/gi, 'Authorization: Bearer ***');
    out = out.replace(/"authorization"\s*:\s*"[^"]+"/gi, '"authorization": "***"');
    return out;
  }

  info(msg: string) {
    console.log(`[info] ${this.redact(msg)}`);
  }
  warn(msg: string) {
    console.log(`[warn] ${this.redact(msg)}`);
  }
  error(msg: string) {
    console.error(`[error] ${this.redact(msg)}`);
  }
  debug(msg: string) {
    if (this.dev) console.log(`[debug] ${this.redact(msg)}`);
  }
}
