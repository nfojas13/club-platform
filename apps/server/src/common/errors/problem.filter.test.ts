import type { ArgumentsHost } from '@nestjs/common';
import { describe, expect, it } from 'vitest';
import { captureLogger } from '../../../test/helpers.js';
import { TargetOperatorNotFoundError } from '../../auth/permissions/permission.service.js';
import { TransactionConflictError } from '../../db/errors.js';
import { IdempotencyCodes, IdempotencyResponseError } from '../../db/index.js';
import { ProblemFilter } from './problem.filter.js';
import { notFound, ProblemException } from './problem.js';

function run(exception: unknown) {
  const sent: { status?: number; headers: Record<string, string>; body?: string } = { headers: {} };
  const res = {
    headersSent: false,
    status(code: number) {
      sent.status = code;
      return res;
    },
    setHeader(name: string, value: string) {
      sent.headers[name] = value;
      return res;
    },
    send(body: string) {
      sent.body = body;
    },
    end: () => undefined,
  };
  const host = {
    switchToHttp: () => ({
      getResponse: () => res,
      getRequest: () => ({ method: 'POST', path: '/x' }),
    }),
  } as unknown as ArgumentsHost;
  const { logger, capture } = captureLogger();
  new ProblemFilter(logger).catch(exception, host);
  return { sent, capture };
}

describe('ProblemFilter and idempotency errors', () => {
  it('maps idempotency_request_in_progress to 409 with Retry-After', () => {
    const { sent } = run(new ProblemException(409, IdempotencyCodes.inProgress, 'later'));
    expect(sent.status).toBe(409);
    expect(sent.headers['Retry-After']).toBe('1');
    expect(JSON.parse(sent.body ?? '{}')).toMatchObject({
      code: 'idempotency_request_in_progress',
    });
  });
  it('does not add Retry-After to other problems', () => {
    const { sent } = run(new ProblemException(422, IdempotencyCodes.reused));
    expect(sent.status).toBe(422);
    expect(sent.headers['Retry-After']).toBeUndefined();
  });
  it('maps an unstorable response to a generic 500 without the reason', () => {
    const { sent, capture } = run(new IdempotencyResponseError('secret_key'));
    expect(sent.status).toBe(500);
    const problem = JSON.parse(sent.body ?? '{}') as Record<string, unknown>;
    expect(problem.code).toBe('internal_error');
    expect(sent.body).not.toMatch(/secret_key|stored|idempotency/i);
    expect(capture.text).toContain('unhandled error');
  });
});

describe('ProblemFilter for lock conflicts', () => {
  it('a transaction that lost every retry is a 409 with Retry-After, not a 500', () => {
    const { sent } = run(new TransactionConflictError('40P01', 3));
    expect(sent.status).toBe(409);
    expect(sent.headers['Retry-After']).toBe('1');
    expect(JSON.parse(sent.body ?? '{}')).toMatchObject({ status: 409, code: 'conflict' });
    expect(sent.body).not.toContain('40P01');
  });

  it('a missing target operator answers exactly like a record that cannot be seen', () => {
    const { sent: missing } = run(new TargetOperatorNotFoundError());
    const { sent: unseen } = run(notFound());
    expect(missing.status).toBe(404);
    expect(missing.body).toBe(unseen.body);
  });
});
