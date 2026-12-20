import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { ProblemException } from '../errors/problem.js';
import { ZodValidationPipe, assertStrict } from './zod-validation.pipe.js';

describe('assertStrict', () => {
  it.each([
    ['a nested object', z.strictObject({ a: z.object({ b: z.string() }) }), '/a'],
    ['an array element', z.strictObject({ l: z.array(z.object({})) }), '/l/*'],
    ['an optional object', z.strictObject({ o: z.object({}).optional() }), '/o/*'],
    ['a nullable object', z.strictObject({ o: z.object({}).nullable() }), '/o/*'],
    ['a union option', z.strictObject({ u: z.union([z.object({}), z.string()]) }), '/u/*'],
    ['a record value', z.strictObject({ r: z.record(z.string(), z.object({})) }), '/r/*'],
    ['a tuple item', z.strictObject({ t: z.tuple([z.object({})]) }), '/t/*'],
    [
      'an intersection side',
      z.strictObject({ i: z.intersection(z.strictObject({}), z.object({})) }),
      '/i/*',
    ],
    ['a looseObject', z.strictObject({ o: z.looseObject({}) }), '/o'],
    ['the root', z.object({ a: z.string() }), '(root)'],
    ['a default wrapper', z.strictObject({ d: z.object({}).default({}) }), '/d/*'],
    ['a pipe', z.strictObject({ p: z.object({}).pipe(z.any()) }), '/p/*'],
    ['a lazy schema', z.strictObject({ z: z.lazy(() => z.object({})) }), '/z/*'],
  ])('refuses %s that is not strict', (_name, schema, where) => {
    expect(() => {
      assertStrict(schema);
    }).toThrow(where);
  });

  it('accepts a fully strict schema, including a recursive one', () => {
    type Node = { child?: Node };
    const node: z.ZodType<Node> = z.lazy(() => z.strictObject({ child: node.optional() }));
    expect(() => {
      assertStrict(z.strictObject({ a: z.strictObject({ l: z.array(node) }), s: z.string() }));
    }).not.toThrow();
  });

  it('is applied when a pipe is made', () => {
    expect(() => new ZodValidationPipe(z.object({ a: z.object({}) }))).toThrow('z.strictObject');
  });
});

describe('ZodValidationPipe', () => {
  const pipe = new ZodValidationPipe(z.strictObject({ n: z.number() }));

  it('throws a validation_failed problem with errors for a body that is not an object', () => {
    try {
      pipe.transform([1]);
      expect.unreachable();
    } catch (err) {
      expect(err).toBeInstanceOf(ProblemException);
      expect((err as ProblemException).errors).toEqual([{ pointer: '', code: 'invalid_type' }]);
    }
  });
});
