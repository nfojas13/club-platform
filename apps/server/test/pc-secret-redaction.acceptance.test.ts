import { describe, expect, it } from 'vitest';
import { captureLogger } from './helpers.js';

/** P2-06: what the logger writes, whatever shape a PC secret is logged in. All values are fake. */

const KEY = 'C'.repeat(43);
const CODE = `CLUB1:club.example.test:8443:${KEY}`;

const written = (value: unknown): string => {
  const { capture, logger } = captureLogger();
  logger.info({ value }, 'a line');
  logger.error(value instanceof Error ? value : { err: value }, 'another line');
  logger.warn(typeof value === 'string' ? value : JSON.stringify(value));
  expect(capture.raw.length).toBe(3);
  return capture.text;
};

describe('rule-10 the logger never writes a setup key, a setup code or a PC code', () => {
  it.each([
    'setupKey',
    'setupCode',
    'staffCode',
    'recoveryCode',
    'setup_key',
    'SETUP_CODE',
    'staff-code',
    'recovery_code',
  ])('under the field %s, also nested', (field) => {
    expect(written({ body: [{ [field]: KEY }] })).not.toContain(KEY);
  });

  it.each([
    ['alone', CODE],
    ['without a port', `CLUB1:club.example.test:${KEY}`],
    ['inside a sentence', `the image holds ${CODE}. Keep it.`],
    ['inside quotes', `"${CODE}"`],
    ['inside brackets', `(${CODE}) [${CODE}]`],
    ['in a list', [CODE]],
    ['as a value under a harmless name', { note: CODE }],
    ['in an error message', new Error(`bad code ${CODE}`)],
    ['in the cause of an error', new Error('outer', { cause: new Error(CODE) })],
  ])('a CLUB1 code %s', (_where, value) => {
    expect(written(value)).not.toContain(KEY);
  });
});
