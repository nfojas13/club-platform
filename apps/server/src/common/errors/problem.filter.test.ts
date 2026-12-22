import type { ArgumentsHost } from '@nestjs/common';
import { describe, expect, it } from 'vitest';
import type { Logger } from 'pino';
import { TargetOperatorNotFoundError } from '../../auth/permissions/permission.service.js';
import { TransactionConflictError } from '../../db/errors.js';
import { ProblemFilter } from './problem.filter.js';
import { notFound } from './problem.js';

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
    end() {},
  };
  const host = {
    switchToHttp: () => ({
      getResponse: () => res,
      getRequest: () => ({ method: 'POST', path: '/x' }),
    }),
  } as unknown as ArgumentsHost;
  new ProblemFilter({ error: () => undefined } as unknown as Logger).catch(exception, host);
  return sent;
}

describe('ProblemFilter for lock conflicts', () => {
  it('a transaction that lost every retry is a 409 with Retry-After, not a 500', () => {
    const sent = run(new TransactionConflictError('40P01', 3));
    expect(sent.status).toBe(409);
    expect(sent.headers['Retry-After']).toBe('1');
    expect(JSON.parse(sent.body ?? '{}')).toMatchObject({ status: 409, code: 'conflict' });
    expect(sent.body).not.toContain('40P01');
  });

  it('a missing target operator answers exactly like a record that cannot be seen', () => {
    const missing = run(new TargetOperatorNotFoundError());
    const unseen = run(notFound());
    expect(missing.status).toBe(404);
    expect(missing.body).toBe(unseen.body);
  });
});
