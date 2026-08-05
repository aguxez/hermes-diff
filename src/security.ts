// Local HTTP security: same-origin checks, per-launch CSRF token, path containment.

import { randomUUID } from 'node:crypto';
import { resolve, relative, sep } from 'node:path';
import { realpathSync } from 'node:fs';

export interface SecurityContext {
  csrfToken: string;
  allowedOrigins: string[];
  port: number;
}

export function createSecurityContext(port: number): SecurityContext {
  const origins = new Set<string>([
    `http://127.0.0.1:${port}`,
    `http://localhost:${port}`,
    `http://[::1]:${port}`,
  ]);
  return { csrfToken: randomUUID(), allowedOrigins: Array.from(origins), port };
}

export function sameOriginOk(ctx: SecurityContext, originHeader: string | null): boolean {
  if (!originHeader) return true; // non-browser clients (curl) omit Origin
  return ctx.allowedOrigins.includes(originHeader);
}

export function csrfOk(ctx: SecurityContext, header: string | null): boolean {
  return header === ctx.csrfToken;
}

export function requireCsrf(ctx: SecurityContext, request: Request): { ok: boolean; reason?: string } {
  const origin = request.headers.get('origin');
  if (!sameOriginOk(ctx, origin)) {
    return { ok: false, reason: `Origin not allowed: ${origin ?? '(none)'}` };
  }
  const token = request.headers.get('x-csrf-token');
  if (!csrfOk(ctx, token)) {
    return { ok: false, reason: 'Missing or invalid X-CSRF-Token' };
  }
  return { ok: true };
}

// Resolve a path and verify it stays inside `root`. Uses realpath so symlink
// escapes are rejected. Returns null when containment fails.
export function containedPath(root: string, candidate: string): string | null {
  const resolvedRoot = resolve(root);
  const resolvedCandidate = resolve(resolvedRoot, candidate);
  if (resolvedCandidate === resolvedRoot) return resolvedCandidate;
  const rel = relative(resolvedRoot, resolvedCandidate);
  if (rel.startsWith('..') || rel.includes(`..${sep}`) || rel === '..') return null;
  // Reject paths that walk up through symlinks.
  try {
    const realCandidate = realpathSync(resolvedCandidate);
    const realRoot = realpathSync(resolvedRoot);
    const relReal = relative(realRoot, realCandidate);
    if (relReal.startsWith('..') || relReal === '..') return null;
    return resolvedCandidate;
  } catch {
    return null; // missing file: caller decides (reads are validated before use)
  }
}

// Git ref names for base selection: allow conservative ref patterns only.
const REF_RE = /^[A-Za-z0-9._/+\-]+$/;
export function validBaseRef(ref: string): boolean {
  if (ref.length === 0 || ref.length > 200) return false;
  if (!REF_RE.test(ref)) return false;
  // Reject traversal and hidden components: no '..', no leading '.' or '/'.
  if (ref.includes('..')) return false;
  if (ref.startsWith('.') || ref.startsWith('/')) return false;
  if (ref.includes('/.')) return false;
  return true;
}
