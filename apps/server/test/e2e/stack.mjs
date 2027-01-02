// The server side of the web end-to-end tests (P1-34): a database and roles of its own, migrated, with
// an owner and the demo data, and the built API and worker on ports of its own. Everything is removed
// again when the parent says stop, goes away, or presses Ctrl+C.
//
// Test code only: it is not part of `dist`. No setup guard is switched off. The questions of
// `db:create-owner` and `db:seed` are answered by a scripted prompter given to the same functions.
//
// It runs the built server (`dist`), so build first. Started by apps/manager-web/e2e/global-setup.ts,
// which gives E2E_API_PORT, E2E_INTERNAL_PORT and E2E_WEB_ORIGIN and reads the answer over IPC.
/* global fetch, AbortSignal, URL */
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import process from 'node:process';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { parseEnv } from 'node:util';
import pg from 'pg';
import { Secret } from '../../dist/common/secret.js';
import { defaultMigrationsDir } from '../../dist/db/constants.js';
import { migrate } from '../../dist/db/migrations/runner.js';
import { bootstrapRoles } from '../../dist/db/roles/bootstrap.js';
import { openSetupContext } from '../../dist/setup/context.js';
import { askAndCreateOwner } from '../../dist/setup/create-owner.js';
import { assertSeedAllowed, confirmSeedTarget, seedDemo } from '../../dist/setup/seed.js';

/** The same key as test/integration/sandbox.ts: role set-ups of parallel runs wait for each other. */
const BOOTSTRAP_LOCK_KEY = 7_160_001;
const ORGANIZATION = 'E2E Club';
const OWNER = 'e2e_owner';

/** `.env` and `.env.admin` as values only. What the process already has wins, as with Node. */
function settings() {
  const values = {};
  for (const name of ['.env', '.env.admin']) {
    try {
      Object.assign(
        values,
        parseEnv(readFileSync(new URL(`../../../../${name}`, import.meta.url), 'utf8')),
      );
    } catch (err) {
      if (err.code !== 'ENOENT') throw err;
    }
  }
  return { ...values, ...process.env };
}

const env = settings();
const host = env.POSTGRES_HOST ?? '127.0.0.1';
const port = Number(env.POSTGRES_PORT ?? '5432');
const superuser = env.POSTGRES_SUPERUSER ?? 'postgres';
const superuserPassword = env.POSTGRES_SUPERUSER_PASSWORD;

const id = randomBytes(4).toString('hex');
// Only these three names are ever created or dropped.
const database = `club_e2e_${id}`;
const appRole = `e2e${id}_app`;
const migratorRole = `e2e${id}_mig`;
const appPassword = randomBytes(20).toString('hex');
const migratorPassword = randomBytes(20).toString('hex');
const databaseUrl = (role, password) =>
  `postgres://${role}:${password}@${host}:${port}/${database}`;

async function asSuperuser(work) {
  const client = new pg.Client({
    host,
    port,
    user: superuser,
    password: superuserPassword,
    database: 'postgres',
    connectionTimeoutMillis: 5000,
  });
  await client.connect();
  try {
    return await work(client);
  } finally {
    await client.end();
  }
}

async function createDatabase() {
  await asSuperuser(async (admin) => {
    await admin.query(`CREATE DATABASE ${database}`);
    // Ends with this connection. bootstrapRoles changes rights on the shared "postgres" database.
    await admin.query("SET lock_timeout = '120s'");
    await admin.query('SELECT pg_advisory_lock($1)', [BOOTSTRAP_LOCK_KEY]);
    await bootstrapRoles({
      host,
      port,
      database,
      superuser,
      superuserPassword: new Secret(superuserPassword),
      app: { role: appRole, password: new Secret(appPassword) },
      migrator: { role: migratorRole, password: new Secret(migratorPassword) },
    });
  });
  await migrate({
    url: new Secret(databaseUrl(migratorRole, migratorPassword)),
    dir: defaultMigrationsDir(),
    appRole,
  });
}

async function dropDatabase() {
  await asSuperuser(async (admin) => {
    await admin.query(`DROP DATABASE IF EXISTS ${database} WITH (FORCE)`);
    await admin.query(`DROP ROLE IF EXISTS ${appRole}`);
    await admin.query(`DROP ROLE IF EXISTS ${migratorRole}`);
  });
}

/** `db:create-owner`, then `db:seed`, with the answers a person would type. */
async function loadData(serverEnv, ownerPassword) {
  const answers = [
    [/^Organization name/, ORGANIZATION],
    [/^Currency/, 'PHP'],
    [/^Time zone/, ''],
    [/^Default language/, ''],
    [/^Owner user name/, OWNER],
    [/^Owner display name/, 'E2E Owner'],
    [/^Owner password/, ownerPassword],
    [/^Type the password again/, ownerPassword],
    [/^Type yes to create/, 'yes'],
    [/^Type the organization name to continue/, ORGANIZATION],
  ];
  const ask = async (question) => {
    const found = answers.find(([pattern]) => pattern.test(question.trim()));
    if (!found) throw new Error(`The setup asked something new: ${question}`);
    return found[1];
  };
  // A refused answer would be asked again for ever; a refusal message ends the run instead.
  let asked = 0;
  const limited = (question) => {
    if (++asked > answers.length) throw new Error('The setup refused an answer of the script');
    return ask(question);
  };
  const prompter = { ask: limited, askHidden: limited, close: () => undefined };
  const quiet = () => undefined;

  const context = await openSetupContext(serverEnv);
  try {
    await askAndCreateOwner(context, prompter, quiet);
    assertSeedAllowed(serverEnv);
    await confirmSeedTarget(context, serverEnv.DATABASE_URL, prompter, quiet);
    await seedDemo(context);
  } finally {
    await context.database.close();
  }
}

const children = [];
let stopping;
let started;

function start(entry, serverEnv) {
  const child = spawn(process.execPath, [fileURLToPath(new URL(entry, import.meta.url))], {
    env: serverEnv,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  // The last lines only, shown when something goes wrong. The server's logs are redacted.
  const lines = [];
  const keep = (chunk) => {
    lines.push(...String(chunk).split('\n').filter(Boolean));
    lines.splice(0, lines.length - 40);
  };
  child.stdout.on('data', keep);
  child.stderr.on('data', keep);
  const running = { child, entry, lines, exited: once(child, 'exit') };
  child.on('exit', (code) => {
    if (stopping === undefined) {
      process.stderr.write(`${entry} stopped early (${code}):\n${lines.join('\n')}\n`);
      void stop(1);
    }
  });
  children.push(running);
  return running;
}

async function waitUntilReady(internalPort, api) {
  const deadline = Date.now() + 60_000;
  for (;;) {
    if (stopping !== undefined) throw new Error('Stopped before the API was ready');
    try {
      const reply = await fetch(`http://127.0.0.1:${internalPort}/api/v1/health/ready`, {
        signal: AbortSignal.timeout(2000),
      });
      if (reply.ok) return;
    } catch {
      // Not listening yet.
    }
    if (Date.now() > deadline) {
      throw new Error(`The API did not become ready:\n${api.lines.join('\n')}`);
    }
    await delay(100);
  }
}

function stop(exitCode) {
  stopping ??= (async () => {
    let code = exitCode;
    // Stopped while still setting up: finish that step first, so that nothing is made afterwards.
    await started?.catch(() => undefined);
    for (const { child } of children) child.kill();
    await Promise.all(children.map(({ exited }) => exited));
    try {
      await dropDatabase();
    } catch (err) {
      process.stderr.write(`Could not remove ${database}: ${err.message}\n`);
      code = 1;
    }
    process.exit(code);
  })();
  return stopping;
}

async function main() {
  if (!superuserPassword) {
    throw new Error('POSTGRES_SUPERUSER_PASSWORD is needed (in .env.admin or the environment)');
  }
  if (!['127.0.0.1', 'localhost'].includes(host)) {
    // Databases and roles are created and dropped: only ever on this machine.
    throw new Error('End-to-end tests only run against a PostgreSQL on this machine');
  }
  const { E2E_API_PORT, E2E_INTERNAL_PORT, E2E_WEB_ORIGIN, REDIS_URL } = env;
  if (!E2E_API_PORT || !E2E_INTERNAL_PORT || !E2E_WEB_ORIGIN || !REDIS_URL) {
    throw new Error('E2E_API_PORT, E2E_INTERNAL_PORT, E2E_WEB_ORIGIN and REDIS_URL are needed');
  }

  // Built from nothing: the servers see none of .env.admin and nothing else of .env.
  const system = Object.fromEntries(
    ['PATH', 'Path', 'SystemRoot', 'TEMP', 'TMP', 'HOME']
      .filter((name) => process.env[name] !== undefined)
      .map((name) => [name, process.env[name]]),
  );
  const key = () => randomBytes(48).toString('base64');
  const serverEnv = {
    ...system,
    NODE_ENV: 'test',
    DATABASE_URL: databaseUrl(appRole, appPassword),
    REDIS_URL,
    HOST: '127.0.0.1',
    API_PORT: E2E_API_PORT,
    INTERNAL_HOST: '127.0.0.1',
    INTERNAL_PORT: E2E_INTERNAL_PORT,
    LOG_LEVEL: 'warn',
    TRUST_PROXY: 'false',
    AUTH_ALLOWED_ORIGINS: E2E_WEB_ORIGIN,
    // Setup codes need a name; the e2e origin is an address (P2-36).
    PC_SERVER_NAME: 'club.e2e.test',
    AUTH_JWT_SIGNING_KEY: key(),
    AUTH_IDENTIFIER_HMAC_KEY: key(),
    IDEMPOTENCY_HMAC_KEY: randomBytes(32).toString('base64'),
  };

  await createDatabase();
  const ownerPassword = randomBytes(18).toString('base64url');
  await loadData(serverEnv, ownerPassword);
  const api = start('../../dist/main-api.js', serverEnv);
  start('../../dist/main-worker.js', serverEnv);
  await waitUntilReady(E2E_INTERNAL_PORT, api);
  // A parent that asked to stop or went away is not told: sending would fail, and clean-up must run.
  if (stopping === undefined && process.connected) {
    // The database URL is for tests that move stored times instead of waiting (idle sign-out).
    const adminUrl = databaseUrl(superuser, encodeURIComponent(superuserPassword));
    process.send({ type: 'ready', owner: OWNER, ownerPassword, adminUrl });
  }
}

// Ctrl+C, the parent asking, or the parent gone: all end the same way.
process.on('SIGINT', () => void stop(130));
process.on('SIGTERM', () => void stop(143));
process.on('disconnect', () => void stop(1));
process.on('message', (message) => {
  if (message?.type === 'stop') void stop(0);
});

if (process.send === undefined) {
  process.stderr.write('Run the end-to-end tests with "pnpm test:e2e".\n');
  process.exit(1);
}

started = main();
started.catch((err) => {
  process.stderr.write(`e2e stack failed: ${err.message}\n`);
  void stop(1);
});
