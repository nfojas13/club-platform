import type { LoggerService } from '@nestjs/common';
import pino, { type DestinationStream, type Logger } from 'pino';
import { currentRequestId } from './request-context.js';
import { redact, redactString } from './redact.js';

export type { Logger } from 'pino';

type ChildFunction = (
  this: Logger,
  bindings: pino.Bindings,
  options?: pino.ChildLoggerOptions,
) => Logger;

export interface LoggerOptions {
  readonly level: string;
  readonly service: 'api' | 'worker' | 'lan-helper';
  /** Where the lines go. Tests pass a stream of their own; the default is standard output. */
  readonly destination?: DestinationStream;
}

/**
 * One JSON object per line. Every object passes through `redact`, so a password, token,
 * authorization header, cookie or API key is replaced by a mask wherever it appears.
 */
export function createLogger(options: LoggerOptions): Logger {
  const logger = pino(
    {
      level: options.level,
      base: { service: options.service },
      timestamp: pino.stdTimeFunctions.isoTime,
      messageKey: 'msg',
      formatters: {
        level: (label) => ({ level: label }),
        log: (object) => redact(object) as Record<string, unknown>,
        // `logger.child({ password })`
        bindings: (bindings) => redact(bindings) as Record<string, unknown>,
      },
      mixin: () => {
        const requestId = currentRequestId();
        return requestId === undefined ? {} : { requestId };
      },
      // pino's own err serializer would turn the error into a plain object of type "Object".
      serializers: { err: (err: unknown) => redact(err), error: (err: unknown) => redact(err) },
      hooks: {
        // Masks credentials in the message and in every value that is formatted into it
        // (`log.error('failed %s', url)`). The first argument, when it is an object, is
        // redacted by `formatters.log`.
        logMethod(args, method) {
          const masked = args.map((arg, i) => {
            if (typeof arg === 'string') return redactString(arg);
            return i === 0 ? arg : redact(arg);
          });
          method.apply(this, masked as unknown as Parameters<typeof method>);
        },
      },
    },
    options.destination,
  );
  // pino does not apply `formatters.bindings` to child loggers, so `logger.child({ password })`
  // would be written as is. Children inherit this method, and `this` is the logger it is called on.
  const pinoChild = (Object.getPrototypeOf(logger) as { child: ChildFunction }).child;
  const safeChild = function (
    this: Logger,
    bindings: pino.Bindings,
    childOptions?: pino.ChildLoggerOptions,
  ) {
    // `service` and `requestId` belong to the logger and the request; a child may not set them.
    const rest = Object.fromEntries(
      Object.entries(bindings).filter(([key]) => key !== 'service' && key !== 'requestId'),
    );
    return pinoChild.call(this, redact(rest) as pino.Bindings, childOptions);
  };
  logger.child = safeChild as unknown as Logger['child'];
  return logger;
}

/** Lets NestJS write its own messages (route mapping, errors during start-up) through pino. */
export class NestLogger implements LoggerService {
  constructor(private readonly logger: Logger) {}

  log(message: unknown, context?: string): void {
    this.write('info', message, context);
  }
  error(message: unknown, ...rest: unknown[]): void {
    this.write(
      'error',
      message,
      typeof rest.at(-1) === 'string' ? (rest.at(-1) as string) : undefined,
    );
  }
  warn(message: unknown, context?: string): void {
    this.write('warn', message, context);
  }
  debug(message: unknown, context?: string): void {
    this.write('debug', message, context);
  }
  verbose(message: unknown, context?: string): void {
    this.write('trace', message, context);
  }
  fatal(message: unknown, context?: string): void {
    this.write('fatal', message, context);
  }

  private write(
    level: 'info' | 'error' | 'warn' | 'debug' | 'trace' | 'fatal',
    message: unknown,
    context?: string,
  ): void {
    const text = typeof message === 'string' ? message : JSON.stringify(redact(message));
    this.logger[level]({ context }, text);
  }
}
