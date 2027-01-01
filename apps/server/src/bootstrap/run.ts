import 'reflect-metadata';
import type {
  DynamicModule,
  INestApplication,
  INestApplicationContext,
  Type,
} from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import type { Request, Response } from 'express';
import type { Logger } from 'pino';
import { writeProblem } from '../common/errors/problem.filter.js';
import { problemFor } from '../common/errors/problem.js';
import { ApiModule, InternalModule, WorkerModule } from '../app.module.js';
import type { AccessControlModuleOptions } from '../auth/permissions/index.js';
import { ConfigError, loadConfig, type AppConfig } from '../common/config/config.js';
import { DatabaseModule, DatabaseStartupError } from '../db/index.js';
import { JobQueueModule } from '../db/jobs/index.js';
import { OutboxModule } from '../outbox/index.js';
import { RetentionModule } from '../retention/index.js';
import { NestLogger, createLogger } from '../common/logging/logger.js';
import { requestIdMiddleware } from '../common/logging/request-id.js';
import { AuditModule } from '../modules/audit/index.js';
import { PlacesModule } from '../modules/places/index.js';
import { LiveMapModule } from '../modules/live-map/index.js';
import { MembersModule } from '../modules/members/index.js';
import { DevicesModule, loadDevicesConfig } from '../modules/devices/index.js';
import { OperatorsModule } from '../modules/operators/index.js';
import { OrganizationModule } from '../modules/organization/index.js';
import { RealtimeConsumer, RealtimeModule } from '../modules/realtime/index.js';
import { AccessTokenPrincipalSource, AuthModule, loadAuthConfig } from '../modules/auth/index.js';
import { HealthService } from '../modules/health/index.js';
import { installShutdown, type ProcessLike } from './shutdown.js';

export const API_PREFIX = 'api/v1';

export type Env = Readonly<Record<string, string | undefined>>;

export interface RunDeps {
  readonly env: Env;
  /**
   * Whether this process uses the database. Production entry points say true: the process then
   * refuses to start unless the database is reachable and fully migrated. Required, so that
   * leaving it out is a compile error and not a process that quietly runs without a check.
   */
  readonly withDatabase: boolean;
  /**
   * Whether the API serves operator sign-in. The production entry point says true: the process
   * then refuses to start without strong signing keys. Needs `withDatabase`.
   */
  readonly withAuth?: boolean;
  readonly proc: ProcessLike;
  /** Receives the message for a configuration error. Defaults to standard error. */
  readonly stderr?: (text: string) => void;
}

export interface RunningApi {
  readonly app: INestApplication;
  readonly config: AppConfig;
  /** The port the server is actually bound to. */
  readonly port: number;
  /** The internal listener: health and metrics. */
  readonly internalApp: INestApplication;
  readonly internalPort: number;
}

export interface RunningWorker {
  readonly app: INestApplicationContext;
  readonly config: AppConfig;
}

/** Builds the API application without listening. Tests use this directly. */
export async function createApiApp(
  config: AppConfig,
  logger: Logger,
  extraModules: readonly (Type | DynamicModule)[] = [],
  access?: AccessControlModuleOptions,
): Promise<NestExpressApplication> {
  const app = await NestFactory.create<NestExpressApplication>(
    ApiModule.register({ config, logger }, extraModules, access),
    {
      logger: new NestLogger(logger),
      abortOnError: false,
      // The received bytes, which Utf8BodyInterceptor checks.
      rawBody: true,
      // JSON only, added in prepare: a form on another website cannot send it (ADR 0017).
      bodyParser: false,
    },
  );
  await prepare(app, logger, { readsJson: true });
  return app;
}

/**
 * Builds the application of the internal listener (health and metrics) without listening.
 * `health` is the public application's HealthService. Tests use this directly.
 */
export async function createInternalApp(
  config: AppConfig,
  logger: Logger,
  health: HealthService,
): Promise<NestExpressApplication> {
  const app = await NestFactory.create<NestExpressApplication>(
    InternalModule.register({ config, logger }, health),
    // Every route is a GET: no request body is read.
    { logger: new NestLogger(logger), abortOnError: false, bodyParser: false },
  );
  await prepare(app, logger, { readsJson: false });
  return app;
}

/** What both listeners share: request ID, path prefix, problem format for unknown routes. */
async function prepare(
  app: NestExpressApplication,
  logger: Logger,
  { readsJson }: { readonly readsJson: boolean },
): Promise<void> {
  app.disable('x-powered-by');
  // Before everything else, so that even a malformed body and an unknown route have a request ID.
  app.use(requestIdMiddleware(logger));
  if (readsJson) {
    app.useBodyParser('json');
  }
  app.setGlobalPrefix(API_PREFIX);
  // Nest answers unknown routes below the prefix only. Anything else gets the same problem format.
  await app.init();
  app.use((_req: Request, res: Response) => {
    writeProblem(res, problemFor(404));
  });
}

/** Listens and returns the bound port. A failure names the setting to change. */
async function listenOn(
  app: NestExpressApplication,
  port: number,
  host: string,
  setting: string,
): Promise<number> {
  try {
    await app.listen(port, host);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code ?? 'unknown error';
    throw new Error(`Cannot listen on ${host}:${port} (${code}); check ${setting}`, { cause: err });
  }
  const bound = app.getHttpServer().address();
  return typeof bound === 'object' && bound !== null ? bound.port : port;
}

/** A database that is not ready ends the process like a configuration error does: fixed text, exit 1. */
function refuseStart(err: unknown, deps: RunDeps): undefined {
  if (!(err instanceof DatabaseStartupError)) throw err;
  (deps.stderr ?? ((text) => process.stderr.write(text)))(
    `Database check failed (${err.code}): ${err.message}\n`,
  );
  deps.proc.exit(1);
  return undefined;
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

/** Like readConfig, for the sign-in keys and limits: a wrong value ends the process with exit code 1. */
function readAuthConfig(deps: RunDeps) {
  try {
    return loadAuthConfig(deps.env);
  } catch (err) {
    if (!(err instanceof ConfigError)) throw err;
    (deps.stderr ?? ((text) => process.stderr.write(text)))(`${err.message}\n`);
    deps.proc.exit(1);
    return undefined;
  }
}

/** Like readAuthConfig, for the settings of adding PCs. */
function readDevicesConfig(deps: RunDeps) {
  try {
    return loadDevicesConfig(deps.env);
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

  let app: NestExpressApplication;
  try {
    const authConfig = deps.withAuth === true ? readAuthConfig(deps) : undefined;
    if (deps.withAuth === true && authConfig === undefined) return undefined;
    const devicesConfig = deps.withAuth === true ? readDevicesConfig(deps) : undefined;
    if (deps.withAuth === true && devicesConfig === undefined) return undefined;
    app = await createApiApp(
      config,
      logger,
      deps.withDatabase
        ? [
            DatabaseModule.register(),
            AuditModule.register(),
            // Operator management needs the sign-in pieces (password hasher, sessions, principal).
            ...(authConfig === undefined || devicesConfig === undefined
              ? []
              : [
                  AuthModule.register({ config: authConfig }),
                  OperatorsModule.register(),
                  OrganizationModule.register(),
                  MembersModule.register(),
                  PlacesModule.register(),
                  DevicesModule.register({ config: devicesConfig }),
                  LiveMapModule.register(),
                  RealtimeModule.register({
                    allowedOrigins: authConfig.sessions.allowedOrigins ?? [],
                  }),
                ]),
          ]
        : [],
      // With sign-in, the guard learns who calls from the access token.
      authConfig === undefined || !deps.withDatabase
        ? undefined
        : { principalSource: AccessTokenPrincipalSource },
    );
  } catch (err) {
    return refuseStart(err, deps);
  }
  const health = app.get(HealthService);
  let internalApp: NestExpressApplication;
  try {
    internalApp = await createInternalApp(config, logger, health);
  } catch (err) {
    await app.close();
    throw err;
  }
  // The internal listener closes last, so that readiness answers (not ready) until the end.
  const close = async (): Promise<void> => {
    try {
      await app.close();
    } finally {
      await internalApp.close();
    }
  };
  installShutdown({
    close,
    beforeClose: () => {
      health.beginDrain();
    },
    graceMs: config.shutdownGraceMs,
    timeoutMs: config.shutdownTimeoutMs,
    logger,
    proc: deps.proc,
  });
  let internalPort: number;
  let port: number;
  try {
    internalPort = await listenOn(
      internalApp,
      config.internalPort,
      config.internalHost,
      'INTERNAL_PORT and INTERNAL_HOST',
    );
    port = await listenOn(app, config.port, config.host, 'API_PORT and HOST');
  } catch (err) {
    await close();
    throw err;
  }
  logger.info({ host: config.internalHost, port: internalPort }, 'internal listener listening');
  logger.info({ host: config.host, port, nodeEnv: config.nodeEnv }, 'api listening');
  return { app, config, port, internalApp, internalPort };
}

/** Entry point of the worker process: the same modules and configuration, without HTTP. */
export async function runWorker(deps: RunDeps): Promise<RunningWorker | undefined> {
  const config = readConfig(deps);
  if (config === undefined) return undefined;
  const logger = createLogger({ level: config.logLevel, service: 'worker' });

  let app: INestApplicationContext;
  try {
    // One module instance, so that the outbox and the job queue share the process's connection pool.
    const database = DatabaseModule.register();
    app = await NestFactory.createApplicationContext(
      WorkerModule.register(
        { config, logger },
        deps.withDatabase
          ? [
              database,
              OutboxModule.forWorker({ imports: [database], consumers: [RealtimeConsumer] }),
              JobQueueModule.register({ imports: [database], supervise: true }),
              RetentionModule.forWorker({ imports: [database] }),
            ]
          : [],
      ),
      {
        logger: new NestLogger(logger),
        abortOnError: false,
      },
    );
  } catch (err) {
    return refuseStart(err, deps);
  }
  installShutdown({
    close: () => app.close(),
    timeoutMs: config.shutdownTimeoutMs,
    logger,
    proc: deps.proc,
  });
  return { app, config };
}
