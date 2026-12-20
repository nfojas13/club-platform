import { Injectable, type PipeTransform } from '@nestjs/common';
import type { FieldProblem } from '@club/contracts';
import { z } from 'zod';
import { ProblemCodes, ProblemException } from '../errors/problem.js';

const MAX_POINTER_LENGTH = 200;

function escapePointerSegment(segment: PropertyKey): string {
  return String(segment).replaceAll('~', '~0').replaceAll('/', '~1');
}

function pointerOf(path: readonly PropertyKey[]): string {
  const pointer = path.map((segment) => `/${escapePointerSegment(segment)}`).join('');
  return pointer.slice(0, MAX_POINTER_LENGTH);
}

/**
 * The codes of the contract's `KnownFieldProblemCode`. The validator's own names and messages
 * are never sent. `password_too_weak` and `password_unchanged` come from services, not from here.
 */
export type FieldCode =
  | 'unknown_field'
  | 'required'
  | 'invalid_type'
  | 'invalid_format'
  | 'invalid_value'
  | 'too_small'
  | 'too_big';

function fieldCodeOf(issue: z.core.$ZodIssue, received: unknown): FieldCode {
  switch (issue.code) {
    case 'unrecognized_keys':
      return 'unknown_field';
    case 'invalid_type':
      return received === undefined ? 'required' : 'invalid_type';
    case 'too_small':
      return 'too_small';
    case 'too_big':
      return 'too_big';
    case 'invalid_format':
      return 'invalid_format';
    case 'invalid_value':
    case 'invalid_key':
    case 'invalid_element':
    case 'not_multiple_of':
      return 'invalid_value';
    default:
      // invalid_union, custom and anything a later zod adds.
      return 'invalid_value';
  }
}

function valueAt(root: unknown, path: readonly PropertyKey[]): unknown {
  let current = root;
  for (const segment of path) {
    if (typeof current !== 'object' || current === null) return undefined;
    current = (current as Record<PropertyKey, unknown>)[segment];
  }
  return current;
}

/** Field errors that name the field and the kind of mistake, never the value sent. */
export function toFieldProblems(error: z.ZodError, input: unknown): FieldProblem[] {
  const problems: FieldProblem[] = [];
  for (const issue of error.issues) {
    if (issue.code === 'unrecognized_keys') {
      for (const key of issue.keys) {
        problems.push({ pointer: pointerOf([...issue.path, key]), code: 'unknown_field' });
      }
    } else {
      problems.push({
        pointer: pointerOf(issue.path),
        code: fieldCodeOf(issue, valueAt(input, issue.path)),
      });
    }
  }
  return problems;
}

/** The part of zod's internal definition that the walk reads. */
interface Def {
  readonly type: string;
  readonly shape?: Readonly<Record<string, z.core.$ZodType>>;
  readonly catchall?: z.core.$ZodType;
  readonly element?: z.core.$ZodType;
  readonly innerType?: z.core.$ZodType;
  readonly valueType?: z.core.$ZodType;
  readonly keyType?: z.core.$ZodType;
  readonly options?: readonly z.core.$ZodType[];
  readonly left?: z.core.$ZodType;
  readonly right?: z.core.$ZodType;
  readonly items?: readonly z.core.$ZodType[];
  readonly rest?: z.core.$ZodType | null;
  readonly in?: z.core.$ZodType;
  readonly out?: z.core.$ZodType;
  readonly getter?: () => z.core.$ZodType;
}

/**
 * Throws if an object anywhere inside `schema` would silently drop unknown fields (that is,
 * is not made with `z.strictObject`). It looks into arrays, optional, nullable and default
 * wrappers, unions, intersections, records, tuples, pipes and lazy schemas.
 */
export function assertStrict(schema: z.core.$ZodType, path = '', seen = new Set<unknown>()): void {
  if (seen.has(schema)) return;
  seen.add(schema);
  const def = schema._zod.def as unknown as Def;
  const here = path === '' ? '(root)' : path;
  const visit = (child: z.core.$ZodType | null | undefined, segment: string): void => {
    if (child) assertStrict(child, `${path}/${segment}`, seen);
  };

  if (def.type === 'object') {
    if (def.catchall === undefined || def.catchall._zod.def.type !== 'never') {
      throw new Error(
        `Schema object at ${here} must use z.strictObject, so unknown fields are refused.`,
      );
    }
    for (const [key, child] of Object.entries(def.shape ?? {})) visit(child, key);
    return;
  }
  visit(def.element, '*');
  visit(def.innerType, '*');
  visit(def.valueType, '*');
  visit(def.left, '*');
  visit(def.right, '*');
  visit(def.rest, '*');
  visit(def.in, '*');
  visit(def.out, '*');
  def.options?.forEach((option) => visit(option, '*'));
  def.items?.forEach((item) => visit(item, '*'));
  if (def.getter) visit(def.getter(), '*');
}

/**
 * Validates a body, query or parameter object. Every object in the schema must be a
 * `z.strictObject` (checked when the pipe is made), so a field that the schema does not list is
 * refused, at any depth, instead of being dropped without notice.
 *
 *   @Body(new ZodValidationPipe(z.strictObject({ name: z.string().min(1) }))) body: ...
 */
@Injectable()
export class ZodValidationPipe<S extends z.ZodObject> implements PipeTransform<
  unknown,
  z.output<S>
> {
  constructor(private readonly schema: S) {
    assertStrict(schema);
  }

  transform(value: unknown): z.output<S> {
    const input = value === undefined ? {} : value;
    const result = this.schema.safeParse(input);
    if (!result.success) {
      throw new ProblemException(
        400,
        ProblemCodes.validationFailed,
        'One or more fields are not valid.',
        toFieldProblems(result.error, input),
      );
    }
    return result.data;
  }
}
