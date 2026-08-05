// Client build via Bun's bundler. HTML entrypoint: index.html references
// ./main.tsx; Bun.build bundles the whole React graph into dist/.

import { mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';

export const DIST_DIR = join(import.meta.dir, '..', 'dist');

export async function buildClient(_force = false): Promise<void> {
  // Always rebuild: cli.ts and the build script both want a fresh bundle, and
  // stale hashed chunks must not accumulate.
  rmSync(DIST_DIR, { recursive: true, force: true });
  mkdirSync(DIST_DIR, { recursive: true });
  const out = await Bun.build({
    entrypoints: [join(import.meta.dir, '..', 'client', 'index.html')],
    outdir: DIST_DIR,
    minify: true,
    sourcemap: 'external',
    target: 'browser',
    define: {
      'process.env.NODE_ENV': JSON.stringify('production'),
    },
  });
  if (!out.success) {
    for (const log of out.logs) console.error(String(log));
    throw new Error('Client build failed');
  }
}

// Run directly: `bun run build` (or `bun scripts/build-client.ts`).
// cli.ts imports buildClient instead, so it never executes here.
if (import.meta.main) {
  buildClient()
    .then(() => console.log(`client built → ${DIST_DIR}`))
    .catch((e) => {
      console.error(String(e));
      process.exit(1);
    });
}
