import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { AuditContexts, SystemActor, isIssuedContext } from './audit-context.js';

const id = '0197c0a8-0000-7000-8000-000000000001';

describe('AuditContexts', () => {
  it('issues a frozen context for a verified principal', () => {
    const context = AuditContexts.forPrincipal({
      actorType: 'operator',
      actorId: id,
      app: 'manager_mobile',
    });
    expect(isIssuedContext(context)).toBe(true);
    expect(Object.isFrozen(context)).toBe(true);
    expect(context).toMatchObject({ actorType: 'operator', actorId: id, deviceId: null });
  });
  it('issues a context for a PC that names itself as the source, and for no other PC', () => {
    const device = { actorType: 'device', actorId: id, app: 'client' } as const;
    expect(AuditContexts.forPrincipal({ ...device, deviceId: id })).toMatchObject({
      actorType: 'device',
      deviceId: id,
    });
    expect(() => AuditContexts.forPrincipal(device)).toThrow();
    const other = '0197c0a8-0000-7000-8000-000000000002';
    expect(() => AuditContexts.forPrincipal({ ...device, deviceId: other })).toThrow();
  });
  it('does not recognise a copy or a lookalike', () => {
    const context = AuditContexts.forPrincipal({
      actorType: 'operator',
      actorId: id,
      app: 'client',
    });
    expect(isIssuedContext({ ...context })).toBe(false);
    expect(isIssuedContext(null)).toBe(false);
    expect(isIssuedContext('operator')).toBe(false);
  });
  it.each([
    { actorType: 'system', actorId: id, app: 'server' },
    { actorType: 'operator', actorId: 'nope', app: 'server' },
    { actorType: 'operator', actorId: id, app: 'toaster' },
    { actorType: 'operator', actorId: id, app: 'client', deviceId: 'nope' },
    { actorType: 'operator', actorId: id, app: 'client', deviceId: '' },
  ])('refuses %j', (principal) => {
    expect(() => AuditContexts.forPrincipal(principal as never)).toThrow();
  });
  it('SystemActor needs a job name and has no actor id', () => {
    expect(SystemActor.for('season-reset')).toMatchObject({ actorType: 'system', actorId: null });
    expect(() => SystemActor.for('')).toThrow();
    expect(() => SystemActor.for('Bad Name')).toThrow();
  });
});

/**
 * The factories decide who an audit row blames. Only the authentication code (and jobs, for the
 * system actor) may call them; any other source file that does is a way to put an actor, app or
 * device of its own choosing into the log.
 */
describe('who may call the context factories', () => {
  const root = path.resolve(import.meta.dirname, '../..');
  const files = (dir: string): string[] =>
    readdirSync(dir).flatMap((name) => {
      const full = path.join(dir, name);
      if (statSync(full).isDirectory()) return files(full);
      return full.endsWith('.ts') ? [full] : [];
    });
  const rel = (file: string) => path.relative(root, file).split(path.sep).join('/');
  const offenders = (pattern: RegExp, allowed: RegExp) =>
    files(root)
      .map(rel)
      .filter((file) => !/\.test\.ts$/.test(file) && !allowed.test(file))
      .filter((file) => pattern.test(readFileSync(path.join(root, file), 'utf8')));

  it('AuditContexts is used only in the audit module and the auth module', () => {
    expect(offenders(/\bAuditContexts\b/, /^modules\/(audit|auth)\//)).toEqual([]);
  });
  it('SystemActor is used only in the audit module, the auth module and the worker', () => {
    expect(offenders(/\bSystemActor\b/, /^(modules\/(audit|auth)|worker)\//)).toEqual([]);
  });
  it('commandActor is used only by the server commands of src/setup', () => {
    expect(offenders(/\bcommandActor\b/, /^(modules\/audit|setup)\//)).toEqual([]);
  });
  it('the brand and the issued registry are not imported from elsewhere', () => {
    expect(offenders(/\bisIssuedContext\b/, /^modules\/audit\//)).toEqual([]);
  });
});
