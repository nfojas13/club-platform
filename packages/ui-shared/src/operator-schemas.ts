// Form rules and assignment helpers for operator management, shared by web and mobile. The rules
// only spare the operator a round trip: the server checks everything again.
import { NAME_FORBIDDEN_CHARACTERS } from '@club/contracts';
import { z } from 'zod';

/** For free text that is not a name: no control or bidirectional-control characters. */
// eslint-disable-next-line no-control-regex -- control characters are what it refuses
const PLAIN_TEXT = /^[^\u0000-\u001f\u007f-\u009f\u200e\u200f\u202a-\u202e\u2066-\u2069]+$/;

const trimmed = (max: number) =>
  z
    .string()
    .trim()
    .min(1, { error: 'required', abort: true })
    .max(max, { error: 'too_big', abort: true });

const text = (max: number) => trimmed(max).regex(PLAIN_TEXT, { error: 'invalid_format' });

/** A name people read (operator, permission set, branch, organization), ADR 0020. */
export const nameSchema = trimmed(100).refine((value) => !NAME_FORBIDDEN_CHARACTERS.test(value), {
  error: 'forbidden_characters',
});

/** Up to 128 characters after NFKC, counted as the server counts them. */
export const passwordOfAtLeast = (min: number) =>
  z.string().superRefine((value, context) => {
    const length = [...value.normalize('NFKC')].length;
    const code =
      value === '' ? 'required' : length < min ? 'too_small' : length > 128 ? 'too_big' : undefined;
    if (code) context.addIssue({ code: 'custom', message: code });
  });

const temporaryPassword = passwordOfAtLeast(10);

export const usernameSchema = z
  .string()
  .trim()
  .min(1, { error: 'required', abort: true })
  .min(3, { error: 'too_small', abort: true })
  .max(64, { error: 'too_big', abort: true })
  .regex(/^[A-Za-z0-9._-]+$/, { error: 'invalid_format' });

export const createOperatorSchema = z.object({
  displayName: nameSchema,
  username: usernameSchema,
  temporaryPassword,
});
export const renameOperatorSchema = z.object({ displayName: nameSchema });
/** Disabling and enabling: the reason goes to the audit log. */
export const statusReasonSchema = z.object({ reason: text(500) });
export const resetPasswordSchema = z.object({ temporaryPassword });

export interface AssignmentChoice {
  readonly permissionSetId: string;
  /** Absent means all branches. */
  readonly branchId?: string;
}

export const assignmentKey = ({ permissionSetId, branchId }: AssignmentChoice) =>
  `${permissionSetId}@${branchId ?? 'all'}`;

/** Equal for two lists that give the same access, whatever their order. */
export const assignmentsKey = (list: readonly AssignmentChoice[]) =>
  list.map(assignmentKey).sort().join();

/** ADR 0017: these areas concern the whole organization. It mirrors `isOrganizationLevel` of `@club/domain`, which
 * this package may not import; a test keeps the two equal. */
const ORGANIZATION_AREAS = ['organization', 'operators', 'permission_sets'];

/** Whether the server refuses to give this set for a single branch. */
export function allBranchesOnly(set: {
  readonly systemKey?: string;
  readonly permissions: readonly string[];
}): boolean {
  return (
    set.systemKey === 'owner' ||
    set.permissions.some((key) => ORGANIZATION_AREAS.includes(key.split('.')[0] ?? ''))
  );
}
