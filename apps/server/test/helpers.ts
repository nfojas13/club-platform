import type { Server } from 'node:http';
import { createServer } from 'node:net';
import { Writable } from 'node:stream';
import type { INestApplication, Type } from '@nestjs/common';
import { loadConfig, type AppConfig } from '../src/common/config/config.js';
import { createLogger, type Logger } from '../src/common/logging/logger.js';
import { NoPrincipalSource } from '../src/auth/permissions/index.js';
import { HealthService } from '../src/modules/health/index.js';
import { createApiApp, createInternalApp } from '../src/bootstrap/run.js';
import { op, pub, PROBE_CONTRACT } from './access-probe.module.js';

/** A fake secret. Any test that can print configuration checks that this never appears. */
export const FAKE_SECRET = 'S3cr3t-Passw0rd-do-not-print';

export const validEnv = {
  DATABASE_URL: `postgres://club_app:${FAKE_SECRET}@127.0.0.1:5432/club_platform`,
  REDIS_URL: `redis://:${FAKE_SECRET}@127.0.0.1:6379`,
} as const;

export function testConfig(overrides: Record<string, string> = {}): AppConfig {
  return loadConfig({ ...validEnv, LOG_LEVEL: 'debug', ...overrides });
}

/** Collects the log lines. Each line must be one JSON object. */
export class LogCapture extends Writable {
  readonly raw: string[] = [];

  override _write(chunk: Buffer | string, _encoding: BufferEncoding, done: () => void): void {
    this.raw.push(
      ...chunk
        .toString()
        .split('\n')
        .filter((line) => line !== ''),
    );
    done();
  }

  get lines(): Record<string, unknown>[] {
    return this.raw.map((line) => JSON.parse(line) as Record<string, unknown>);
  }

  get text(): string {
    return this.raw.join('\n');
  }
}

export function captureLogger(level = 'debug', service: 'api' | 'worker' = 'api') {
  const capture = new LogCapture();
  const logger: Logger = createLogger({ level, service, destination: capture });
  return { capture, logger };
}

export async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = typeof address === 'object' && address !== null ? address.port : 0;
      server.close(() => {
        resolve(port);
      });
    });
  });
}

export interface TestApi {
  readonly app: INestApplication;
  readonly base: string;
  /** The internal listener, where health is served (ADR 0017). */
  readonly internalApp: INestApplication;
  readonly internalBase: string;
  readonly capture: LogCapture;
  readonly close: () => Promise<void>;
}

/** Starts the real API on a free port of 127.0.0.1, with extra test-only modules if given. */
export async function startTestApi(extraModules: readonly Type[] = []): Promise<TestApi> {
  const { capture, logger } = captureLogger();
  const config = testConfig();
  // The routes of the test-only SampleModule are public; they are listed here so that the start-up
  // check, which compares routes with the contract, accepts them.
  const contract = [
    ...PROBE_CONTRACT.slice(0, 3),
    op('POST', '/test-only/things', pub()),
    op('GET', '/test-only/boom', pub()),
    op('GET', '/test-only/denied', pub()),
    op('GET', '/test-only/scope', pub()),
  ];
  const app = await createApiApp(config, logger, extraModules, {
    principalSource: NoPrincipalSource,
    contract,
  });
  await app.listen(0, '127.0.0.1');
  const { port } = addressOf(app);
  const internalApp = await createInternalApp(config, logger, app.get(HealthService));
  await internalApp.listen(0, '127.0.0.1');
  return {
    app,
    base: `http://127.0.0.1:${port}`,
    internalApp,
    internalBase: `http://127.0.0.1:${addressOf(internalApp).port}`,
    capture,
    close: async () => {
      await app.close();
      await internalApp.close();
    },
  };
}

export function addressOf(app: INestApplication): { address: string; port: number } {
  const address = (app.getHttpServer() as Server).address();
  if (address === null || typeof address === 'string')
    throw new Error('not listening on a TCP port');
  return address;
}
