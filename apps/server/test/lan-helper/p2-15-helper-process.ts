// For the P2-15 acceptance tests: a wake helper in a process of its own, so that it can be killed.
// Its network is made up and its sender writes to standard output: nothing is sent anywhere.
// The sources of the helper are transpiled into a folder under node_modules, removed afterwards.
import { spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

export interface Packet {
  readonly hex: string;
  readonly port: number;
  readonly address: string;
}

/** A new path for the local socket: a pipe name on Windows, a file in a new folder elsewhere. */
export function socketPath(): string {
  return process.platform === 'win32'
    ? `\\\\.\\pipe\\p2-15-acc-${randomUUID()}`
    : join(mkdtempSync(join(tmpdir(), 'p215-')), 'wake.sock');
}

const CHILD = `
import { startWakeServer } from './lan-helper/wake-server.js';
await startWakeServer({
  path: process.argv[2],
  onError: () => process.exit(2),
  interfaces: () => ({
    eth0: [{ family: 'IPv4', internal: false, address: '192.0.2.10', netmask: '255.255.255.0' }],
  }),
  openSender: async () => ({
    send: async (packet, port, address) => {
      process.stdout.write(JSON.stringify({ hex: packet.toString('hex'), port, address }) + '\\n');
      return true;
    },
    close: () => {},
  }),
});
process.stdout.write('ready\\n');
`;

let built: string | undefined;

function build(): string {
  if (built !== undefined) return built;
  const root = fileURLToPath(
    new URL(`../../node_modules/.cache/p2-15-${randomUUID()}/`, import.meta.url),
  );
  mkdirSync(join(root, 'lan-helper'), { recursive: true });
  writeFileSync(join(root, 'package.json'), '{"type":"module"}');
  for (const name of ['wake-server', 'magic-packet', 'protocol']) {
    const source = readFileSync(
      new URL(`../../src/lan-helper/${name}.ts`, import.meta.url),
      'utf8',
    );
    const { outputText } = ts.transpileModule(source, {
      compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2023 },
    });
    writeFileSync(join(root, 'lan-helper', `${name}.js`), outputText);
  }
  writeFileSync(join(root, 'child.js'), CHILD);
  built = root;
  return root;
}

export function removeHelperBuild(): void {
  if (built !== undefined) rmSync(built, { recursive: true, force: true });
  built = undefined;
}

export interface HelperProcess {
  readonly packets: Packet[];
  /** Ends it the hard way (SIGKILL) and waits until it is gone. */
  readonly kill: () => Promise<void>;
}

export function startHelperProcess(path: string): Promise<HelperProcess> {
  const child: ChildProcess = spawn(process.execPath, [join(build(), 'child.js'), path], {
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const packets: Packet[] = [];
  const gone = new Promise<void>((resolve) => child.once('exit', () => resolve()));
  const kill = async () => {
    child.kill('SIGKILL');
    await gone;
  };
  return new Promise((resolve, reject) => {
    let out = '';
    let err = '';
    child.stderr?.on('data', (chunk) => (err += String(chunk)));
    child.stdout?.on('data', (chunk) => {
      out += String(chunk);
      const lines = out.split('\n');
      out = lines.pop() as string;
      for (const line of lines) {
        if (line === 'ready') resolve({ packets, kill });
        else packets.push(JSON.parse(line) as Packet);
      }
    });
    void gone.then(() => reject(new Error(`the helper process ended: ${err}`)));
  });
}
