import { describe, expect, it } from 'vitest';
import { captureLogger } from '../../../test/helpers.js';
import { NestLogger, type Logger } from './logger.js';
import { runWithRequestContext } from './request-context.js';
import { REDACTED } from './redact.js';

describe('logger', () => {
  it('writes one JSON object per line with level, time and service', () => {
    const { capture, logger } = captureLogger();
    logger.info({ orderId: 5 }, 'hello');
    const [line] = capture.lines;
    expect(line).toMatchObject({ level: 'info', service: 'api', msg: 'hello', orderId: 5 });
    expect(typeof line?.time).toBe('string');
  });

  it('redacts passwords, tokens, authorization headers, cookies and API keys', () => {
    const { capture, logger } = captureLogger();
    logger.info(
      {
        body: { username: 'ana', password: 'pw-secret-1', refreshToken: 'tok-secret-2' },
        req: {
          headers: {
            authorization: 'Bearer jwt-secret-3-xxxxxxxx',
            cookie: 'refresh=cookie-secret-4',
            'x-api-key': 'key-secret-5',
          },
        },
        res: { headers: { 'set-cookie': ['refresh=cookie-secret-6'] } },
        apiKey: 'key-secret-7',
        password: 'pw-secret-8',
      },
      'details',
    );
    const text = capture.text;
    for (const n of [1, 2, 3, 4, 5, 6, 7, 8]) expect(text).not.toMatch(new RegExp(`secret-${n}`));
    expect(text).toContain(REDACTED);
    expect(text).toContain('ana');
  });

  it('redacts a connection string in the message and in an error', () => {
    const { capture, logger } = captureLogger();
    logger.error(
      { err: new Error('failed postgres://u:db-secret-9@h/db') },
      'bad link postgres://u:db-secret-10@h/db',
    );
    expect(capture.text).not.toContain('db-secret');
  });

  it('redacts values formatted into the message', () => {
    const { capture, logger } = captureLogger();
    logger.error(
      { step: 1 },
      'fail %s and %s',
      'postgres://a:fmt-secret-1@h/d',
      'token=fmt-secret-2',
    );
    logger.error('plain fail %s', 'redis://:fmt-secret-3@h');
    logger.warn({ n: 1 }, 'with object %j', { password: 'fmt-secret-4' });
    expect(capture.text).not.toContain('fmt-secret');
    expect(capture.lines[0]).toMatchObject({ step: 1 });
    expect(capture.lines).toHaveLength(3);
  });

  it('redacts child logger bindings', () => {
    const { capture, logger } = captureLogger();
    const child = logger.child({
      password: 'bind-secret-1',
      apiKey: 'bind-secret-2',
      module: 'billing',
    });
    child.info('hello');
    child.child({ token: 'bind-secret-3' }).info('grandchild');
    expect(capture.text).not.toContain('bind-secret');
    expect(capture.lines[0]).toMatchObject({ module: 'billing', password: REDACTED });
  });

  it('redacts key=value text and credential shapes in the message', () => {
    const { capture, logger } = captureLogger();
    logger.info(
      'password=kv-secret-1 and ?token=kv-secret-2 and Bearer kv3 and https://tok-kv-secret-4@h/',
    );
    expect(capture.text).not.toMatch(/kv-secret|Bearer kv3/);
  });

  it.each([
    [
      'an Error in err',
      (l: Logger) => {
        l.error({ err: new TypeError('boom') }, 'm');
      },
      'TypeError',
    ],
    [
      'an Error as the first argument',
      (l: Logger) => {
        l.error(new RangeError('boom'), 'm');
      },
      'RangeError',
    ],
    [
      'a custom error class',
      (l: Logger) => {
        class DbError extends Error {
          override name = 'DbError';
        }
        l.error({ err: new DbError('boom') });
      },
      'DbError',
    ],
  ])('keeps the name of %s and its stack', (_name, write, type) => {
    const { capture, logger } = captureLogger();
    write(logger);
    const err = capture.lines[0]?.err as { type: string; message: string; stack: string };
    expect(err.type).toBe(type);
    expect(err.message).toBe('boom');
    expect(err.stack).toContain('boom');
  });

  it('masks credentials in the message and stack of an Error in err', () => {
    const { capture, logger } = captureLogger();
    logger.error({ err: new Error('cannot reach postgres://u:err-secret@h/d') }, 'm');
    expect(capture.text).not.toContain('err-secret');
  });

  it('ignores the reserved keys service and requestId in child bindings', () => {
    const { capture, logger } = captureLogger();
    const child = logger.child({ service: 'evil', requestId: 'forged-id-1', module: 'm' });
    child.info('outside a request');
    runWithRequestContext({ requestId: 'real-request-1' }, () => {
      child.info('inside a request');
    });
    expect(capture.lines[0]).toMatchObject({ service: 'api', module: 'm' });
    expect(capture.lines[0]).not.toHaveProperty('requestId');
    expect(capture.lines[1]).toMatchObject({ service: 'api', requestId: 'real-request-1' });
    expect(capture.raw[1]?.match(/"requestId"/g)).toHaveLength(1);
    expect(capture.text).not.toMatch(/evil|forged/);
  });

  it('adds the request ID inside a request context', () => {
    const { capture, logger } = captureLogger();
    runWithRequestContext({ requestId: 'req-12345678' }, () => logger.info('inside'));
    logger.info('outside');
    expect(capture.lines[0]).toMatchObject({ requestId: 'req-12345678' });
    expect(capture.lines[1]).not.toHaveProperty('requestId');
  });

  it('carries Nest messages through the same redaction', () => {
    const { capture, logger } = captureLogger();
    const nest = new NestLogger(logger);
    nest.log('Mapped route', 'RouterExplorer');
    nest.error('boom redis://:nest-secret@c:1', undefined, 'Ctx');
    nest.warn({ password: 'nest-secret-2' }, 'Ctx');
    expect(capture.lines[0]).toMatchObject({ msg: 'Mapped route', context: 'RouterExplorer' });
    expect(capture.text).not.toContain('nest-secret');
  });
});
