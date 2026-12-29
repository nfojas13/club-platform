/**
 * The LAN helper (ADR 0025): a process of its own on the server's host network. It loads no
 * database, no application module and no secret, and takes nothing from the network but the
 * discovery question.
 */
import { z } from 'zod';
import {
  ConfigError,
  LOG_LEVELS,
  integer,
  optional,
  parseEnv,
  required,
} from '../common/config/config.js';
import { createLogger } from '../common/logging/logger.js';
import { installShutdown, type ProcessLike } from '../bootstrap/shutdown.js';
import { startDiscoveryResponder, type Responder, type ResponderOptions } from './responder.js';

const SHUTDOWN_TIMEOUT_MS = 5000;

const envSchema = z.object({
  LAN_HELPER_HTTPS_PORT: required(integer(1, 65535, 'must be a port number from 1 to 65535')),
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
  const responder = await startDiscoveryResponder({
    ...deps.listen,
    httpsPort,
    // Ending the process lets the restart policy open a new socket.
    onError: (err) => {
      logger.error({ err }, 'discovery socket failed');
      deps.proc.exit(1);
    },
  });
  installShutdown({
    close: responder.close,
    timeoutMs: SHUTDOWN_TIMEOUT_MS,
    logger,
    proc: deps.proc,
  });
  logger.info({ udpPort: responder.port, httpsPort }, 'lan helper answering discovery');
  return responder;
}
