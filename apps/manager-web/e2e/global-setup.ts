import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { createServer, type AddressInfo, type Server } from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { preview, type PreviewServer } from 'vite';

const HOST = '127.0.0.1';
/** Longer than every wait inside the stack (the role set-up lock is the longest, two minutes). */
const READY_TIMEOUT_MS = 4 * 60_000;
const STOP_TIMEOUT_MS = 60_000;
const app = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const server = path.resolve(app, '../server');

/** Ports nobody uses now, so that a running `pnpm dev` is never touched. */
async function freePorts(count: number): Promise<number[]> {
  const holders: Server[] = [];
  for (let i = 0; i < count; i++) {
    const holder = createServer().listen(0, HOST);
    await once(holder, 'listening');
    holders.push(holder);
  }
  const ports = holders.map((holder) => (holder.address() as AddressInfo).port);
  await Promise.all(holders.map((holder) => once(holder.close(), 'close')));
  return ports;
}

interface Ready {
  readonly type: 'ready';
  readonly owner: string;
  readonly ownerPassword: string;
  readonly adminUrl: string;
}

function ready(stack: ChildProcess): Promise<Ready> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(
      () =>
        reject(
          new Error(
            `The e2e stack was not ready after ${READY_TIMEOUT_MS / 1000} s. Is PostgreSQL up and ` +
              'answering ("pnpm stack:up postgres redis")? Its messages are above.',
          ),
        ),
      READY_TIMEOUT_MS,
    );
    const failed = (err: Error) => {
      clearTimeout(timer);
      reject(err);
    };
    stack.once('message', (message) => {
      clearTimeout(timer);
      resolve(message as Ready);
    });
    stack.once('error', failed);
    stack.once('exit', (code) => failed(new Error(`The e2e stack stopped (${code}); see above`)));
  });
}

async function stop(stack: ChildProcess): Promise<void> {
  if (stack.exitCode === null && stack.signalCode === null) {
    const exited = once(stack, 'exit');
    if (stack.connected) stack.send({ type: 'stop' });
    // A stack that hangs in its set-up cannot clean up either: end it, so that the run ends.
    const timer = setTimeout(() => stack.kill(), STOP_TIMEOUT_MS);
    await exited;
    clearTimeout(timer);
  }
  if (stack.exitCode !== 0) throw new Error('The e2e stack did not clean up; see above');
}

/** Starts the server side and the built web app; the returned function removes all of it. */
export default async function globalSetup(): Promise<() => Promise<void>> {
  for (const built of [path.join(app, 'dist/index.html'), path.join(server, 'dist/main-api.js')]) {
    if (!existsSync(built)) throw new Error('Build first: run "pnpm test:e2e" at the root');
  }
  const [apiPort, internalPort, webPort] = await freePorts(3);
  const origin = `http://${HOST}:${webPort}`;

  const stack = spawn(process.execPath, [path.join(server, 'test/e2e/stack.mjs')], {
    stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
    env: {
      ...process.env,
      E2E_API_PORT: String(apiPort),
      E2E_INTERNAL_PORT: String(internalPort),
      E2E_WEB_ORIGIN: origin,
    },
  });
  let web: PreviewServer | undefined;
  try {
    const { owner, ownerPassword, adminUrl } = await ready(stack);
    // vite.config.ts reads it for the /api proxy, which `preview` shares with the dev server.
    process.env.API_PORT = String(apiPort);
    web = await preview({ root: app, preview: { host: HOST, port: webPort, strictPort: true } });
    // Workers are started afterwards and inherit these.
    process.env.E2E_BASE_URL = origin;
    process.env.E2E_OWNER = owner;
    process.env.E2E_OWNER_PASSWORD = ownerPassword;
    process.env.E2E_ADMIN_DATABASE_URL = adminUrl;
  } catch (err) {
    await stop(stack).catch(() => undefined);
    throw err;
  }

  return async () => {
    try {
      await web?.close();
    } finally {
      await stop(stack);
    }
  };
}
