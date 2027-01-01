/**
 * The LAN helper (ADR 0025): a process of its own on the server's host network. It loads no
 * database, no application module and no secret, takes nothing from the network but the
 * discovery question, and wakes a PC only when the server asks over a local socket.
 */
import { z } from 'zod';
import {
  ConfigError,
  LOG_LEVELS,
  absent,
  integer,
  optional,
  parseEnv,
  required,
} from '../common/config/config.js';
import { createLogger, type Logger } from '../common/logging/logger.js';
import { installShutdown, type ProcessLike } from '../bootstrap/shutdown.js';
import { isSocketPath, SOCKET_PATH_MESSAGE } from './protocol.js';
import { startDiscoveryResponder, type Responder, type ResponderOptions } from './responder.js';
import { startWakeServer, type WakeServer, type WakeServerOptions } from './wake-server.js';

const SHUTDOWN_TIMEOUT_MS = 5000;

const envSchema = z.object({
  LAN_HELPER_HTTPS_PORT: required(integer(1, 65535, 'must be a port number from 1 to 65535')),
  // Left out: the helper only answers discovery.
  LAN_HELPER_SOCKET: z.preprocess(
    (v) => (absent(v) ? undefined : v),
    z
      .string()
      .refine((v) => isSocketPath(v), { error: SOCKET_PATH_MESSAGE })
      .optional(),
  ),
  LOG_LEVEL: optional(
    z.enum(LOG_LEVELS, { error: `must be one of: ${LOG_LEVELS.join(', ')}` }),
    'info',
  ),
});

export interface LanHelperDeps {
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly proc: ProcessLike;
  /** Receives the message for a configuration error. Defaults to standard error. */
  readonly stderr?: (text: string) => void;
  /** Tests only, see ResponderOptions. */
  readonly listen?: Pick<ResponderOptions, 'host' | 'port'>;
  /** Tests only, see WakeServerOptions. */
  readonly wake?: Pick<WakeServerOptions, 'interfaces' | 'openSender'>;
}

/** A socket that cannot be opened is logged only: PCs need discovery to start (ADR 0025). */
async function openWakeSocket(
  options: Omit<WakeServerOptions, 'onError'>,
  logger: Logger,
): Promise<WakeServer | undefined> {
  try {
    const server = await startWakeServer({
      ...options,
      onError: (err) => logger.error({ err }, 'wake socket failed'),
    });
    logger.info('lan helper taking wake requests');
    return server;
  } catch (err) {
    logger.error({ err }, 'wake socket not opened, PCs cannot be woken');
    return undefined;
  }
}

export async function runLanHelper(deps: LanHelperDeps): Promise<Responder | undefined> {
  let config: z.output<typeof envSchema>;
  try {
    config = parseEnv(envSchema, deps.env);
  } catch (err) {
    if (!(err instanceof ConfigError)) throw err;
    (deps.stderr ?? ((text) => process.stderr.write(text)))(`${err.message}\n`);
    deps.proc.exit(1);
    return undefined;
  }
  const logger = createLogger({ level: config.LOG_LEVEL, service: 'lan-helper' });
  const httpsPort = config.LAN_HELPER_HTTPS_PORT;
  // First the discovery port: a second helper fails here and never takes the wake socket.
  const responder = await startDiscoveryResponder({
    ...deps.listen,
    httpsPort,
    // Ending the process lets the restart policy open a new socket.
    onError: (err) => {
      logger.error({ err }, 'discovery socket failed');
      deps.proc.exit(1);
    },
  });
  const wake =
    config.LAN_HELPER_SOCKET === undefined
      ? undefined
      : await openWakeSocket({ ...deps.wake, path: config.LAN_HELPER_SOCKET }, logger);
  const close = async (): Promise<void> => {
    await Promise.all([responder.close(), wake?.close()]);
  };
  installShutdown({ close, timeoutMs: SHUTDOWN_TIMEOUT_MS, logger, proc: deps.proc });
  logger.info({ udpPort: responder.port, httpsPort }, 'lan helper answering discovery');
  return { port: responder.port, close };
}
