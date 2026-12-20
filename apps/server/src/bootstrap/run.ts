import 'reflect-metadata';
import type { INestApplication, INestApplicationContext, Type } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import type { Request, Response } from 'express';
import type { Logger } from 'pino';
import { writeProblem } from '../common/errors/problem.filter.js';
import { problemFor } from '../common/errors/problem.js';
import { ApiModule, WorkerModule } from '../app.module.js';
import { ConfigError, loadConfig, type AppConfig } from '../common/config/config.js';
import { NestLogger, createLogger } from '../common/logging/logger.js';
import { requestIdMiddleware } from '../common/logging/request-id.js';
import { HealthService } from '../modules/health/index.js';
import { installShutdown, type ProcessLike } from './shutdown.js';

export const API_PREFIX = 'api/v1';

export type Env = Readonly<Record<string, string | undefined>>;

export interface RunDeps {
  readonly env: Env;
  readonly proc: ProcessLike;
  /** Receives the message for a configuration error. Defaults to standard error. */
  readonly stderr?: (text: string) => void;
}

export interface RunningApi {
  readonly app: INestApplication;
  readonly config: AppConfig;
  /** The port the server is actually bound to. */
  readonly port: number;
}

export interface RunningWorker {
  readonly app: INestApplicationContext;
  readonly config: AppConfig;
}

/** Builds the API application without listening. Tests use this directly. */
export async function createApiApp(
  config: AppConfig,
  logger: Logger,
  extraModules: readonly Type[] = [],
): Promise<NestExpressApplication> {
  const app = await NestFactory.create<NestExpressApplication>(
    ApiModule.register({ config, logger }, extraModules),
    {
      logger: new NestLogger(logger),
      abortOnError: false,
    },
  );
  app.disable('x-powered-by');
  // Before everything else, so that even a malformed body and an unknown route have a request ID.
  app.use(requestIdMiddleware(logger));
  app.setGlobalPrefix(API_PREFIX);
  // Nest answers unknown routes below the prefix only. Anything else gets the same problem format.
  await app.init();
  app.use((_req: Request, res: Response) => {
    writeProblem(res, problemFor(404));
  });
  return app;
}

function readConfig(deps: RunDeps): AppConfig | undefined {
  try {
    return loadConfig(deps.env);
  } catch (err) {
    if (!(err instanceof ConfigError)) throw err;
    (deps.stderr ?? ((text) => process.stderr.write(text)))(`${err.message}\n`);
    deps.proc.exit(1);
    return undefined;
  }
}

/**
 * Entry point of the API process. A configuration error is printed and ends the process with
 * code 1 before anything starts.
 */
export async function runApi(deps: RunDeps): Promise<RunningApi | undefined> {
  const config = readConfig(deps);
  if (config === undefined) return undefined;
  const logger = createLogger({ level: config.logLevel, service: 'api' });

  const app = await createApiApp(config, logger);
  const health = app.get(HealthService);
  installShutdown({
    close: () => app.close(),
    beforeClose: () => {
      health.beginDrain();
    },
    graceMs: config.shutdownGraceMs,
    timeoutMs: config.shutdownTimeoutMs,
    logger,
    proc: deps.proc,
  });
  await app.listen(config.port, config.host);
  const bound = app.getHttpServer().address();
  const port = typeof bound === 'object' && bound !== null ? bound.port : config.port;
  logger.info({ host: config.host, port, nodeEnv: config.nodeEnv }, 'api listening');
  return { app, config, port };
}

/** Entry point of the worker process: the same modules and configuration, without HTTP. */
export async function runWorker(deps: RunDeps): Promise<RunningWorker | undefined> {
  const config = readConfig(deps);
  if (config === undefined) return undefined;
  const logger = createLogger({ level: config.logLevel, service: 'worker' });

  const app = await NestFactory.createApplicationContext(
    WorkerModule.register({ config, logger }),
    {
      logger: new NestLogger(logger),
      abortOnError: false,
    },
  );
  installShutdown({
    close: () => app.close(),
    timeoutMs: config.shutdownTimeoutMs,
    logger,
    proc: deps.proc,
  });
  return { app, config };
}
