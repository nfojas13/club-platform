import { describe, expect, it } from 'vitest';
import { resources } from './i18n/index.js';
import {
  commandMessageSchema,
  commandOutcome,
  needsConfirmation,
  seatActions,
} from './seat-actions.js';
import { validateForm } from './auth-schemas.js';

const free = { status: 'idle', staffLocked: false, clientVersion: '1.0.0' } as const;
const busy = {
  ...free,
  status: 'in_use',
  session: {
    id: 'x',
    customerKind: 'member',
    displayName: 'Bea',
    status: 'active',
    startedAt: '2027-01-01T00:00:00Z',
    version: 1,
  },
} as const;
const ALL = { sessions: true, control: true, signIn: true };

describe('seat actions', () => {
  it('offers sign-in on a free seat and sign-out on a taken one', () => {
    expect(seatActions(free, ALL)).toEqual([
      'signIn',
      'lock',
      'message',
      'restart',
      'shutdown',
      'wake',
      'maintenanceOn',
    ]);
    expect(seatActions(busy, ALL)[0]).toBe('signOut');
  });

  it('rule-10 offers only what the operator may do', () => {
    expect(seatActions(free, { ...ALL, control: false })).toEqual(['signIn']);
    expect(seatActions(free, { ...ALL, sessions: false })).not.toContain('signIn');
    expect(seatActions(free, { sessions: true, control: false, signIn: false })).toEqual([]);
  });

  it('follows the state of the seat', () => {
    const actions = seatActions(
      { status: 'maintenance', staffLocked: true, clientVersion: undefined },
      ALL,
    );
    expect(actions).toContain('unlock');
    expect(actions).toContain('maintenanceOff');
    expect(actions).not.toContain('lock');
    expect(actions).not.toContain('wake');
  });

  it('confirms the actions that take something away', () => {
    for (const action of ['signOut', 'restart', 'shutdown', 'maintenanceOn'] as const) {
      expect(needsConfirmation(action)).toBe(true);
    }
    expect(needsConfirmation('lock')).toBe(false);
  });

  it('never words sent as done, and treats expired as a failure', () => {
    expect(commandOutcome({ type: 'wake', status: 'sent' })).toEqual({
      key: 'hosts:action.sent.wake',
      failed: false,
    });
    expect(commandOutcome({ type: 'restart', status: 'expired' })).toEqual({
      key: 'hosts:action.expired.restart',
      failed: true,
    });
    expect(commandOutcome({ type: 'lock', status: 'applied' }).key).toBe(
      'hosts:action.applied.lock',
    );
    for (const language of ['en', 'fil'] as const) {
      const { expired } = resources[language].hosts.action;
      for (const text of Object.values(expired)) expect(text).not.toBe('');
    }
    expect(resources.en.hosts.action.expired.shutdown).toContain('signed out all the same');
  });

  it('takes a message of 1 to 300 characters with line breaks', () => {
    const check = (message: string) => {
      const result = validateForm(commandMessageSchema, { message });
      return result.ok ? 'ok' : result.errors.message;
    };
    expect(check('Closing\nsoon')).toBe('ok');
    expect(check('😀'.repeat(300))).toBe('ok');
    expect(check('a'.repeat(301))).toBe('too_big');
    expect(check('   ')).toBe('required');
    expect(check('a\tb')).toBe('invalid_format');
    expect(check('a‮b')).toBe('invalid_format');
  });
});
