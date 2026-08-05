// Entry point. `bun run start -- --repo <path> --host 127.0.0.1 --port 47831`

import { parseArgs, normalizeLoopbackHost, dataDir, ensureDataDir, resolveApiKey, hermesApiUrl, ensureDbFilePerms, usage, APP_NAME } from './config';
import { Logger } from './util';
import { openDb, dbPath, Store } from './db';
import { HermesClient } from './hermes/client';
import { ReviewServer } from './server';
import { buildClient, DIST_DIR } from '../scripts/build-client';

async function main() {
  const logger = new Logger(false);
  let args;
  try {
    args = parseArgs(process.argv.slice(2));
  } catch (e) {
    console.error(String(e));
    console.error(usage());
    process.exit(2);
  }
  if (args.help) {
    console.log(usage());
    process.exit(0);
  }
  logger.dev = args.dev;

  let host: string;
  try {
    host = normalizeLoopbackHost(args.host);
  } catch (e) {
    console.error(String(e));
    process.exit(1);
  }

  const dir = dataDir(process.env);
  ensureDataDir(dir);
  const dbFile = dbPath(dir);
  ensureDbFilePerms(dbFile);

  const key = await resolveApiKey(process.env, logger);
  logger.setRedactValues(key.value ? [key.value] : []);

  let hermes: HermesClient | null = null;
  let apiUrl = '';
  if (key.present) {
    try {
      apiUrl = hermesApiUrl(process.env);
      hermes = new HermesClient(apiUrl, key.value!, logger);
    } catch (e) {
      console.error(String(e));
      process.exit(1);
    }
  } else {
    apiUrl = hermesApiUrl(process.env);
    logger.warn(
      `No API_SERVER_KEY in the environment or keychain (${APP_NAME} / api-server-key). ` +
        'Hermes message flows will be blocked; local review still works.',
    );
  }

  const store = new Store(openDb(dbFile));
  // chmod AFTER open: a freshly created database must be owner-only too.
  ensureDbFilePerms(dbFile);
  const server = new ReviewServer({
    store,
    hermes,
    logger,
    keyPresent: key.present,
    keySource: key.source,
    dataDir: dir,
    apiUrl,
    dev: args.dev,
    distDir: DIST_DIR,
    buildClient: () => buildClient(!args.dev),
  });

  // Rebuild the client on every start (cheap, keeps the bundle fresh).
  try {
    await buildClient(true);
  } catch (e) {
    console.error(`Client build failed: ${String(e)}`);
    process.exit(1);
  }

  await server.start(args.repo, args.port, host);

  const shutdown = async () => {
    await server.stop();
    process.exit(0);
  };
  process.on('SIGINT', () => void shutdown());
  process.on('SIGTERM', () => void shutdown());
}

main().catch((e) => {
  console.error(`Fatal: ${e?.stack ?? e}`);
  process.exit(1);
});
