// Form rules for signing in and changing a password, shared by web and mobile. They only spare the
// operator a round trip: the server checks everything again and also refuses common passwords and
// the username or display name as a password.
import { z } from 'zod';

/** A field code of the contract, or one only the forms know: the last two. */
export type FormFieldCode =
  | 'required'
  | 'invalid_format'
  | 'too_small'
  | 'too_big'
  | 'password_unchanged'
  | 'password_mismatch'
  | 'forbidden_characters';

const MAX_PASSWORD = 128;
const MIN_NEW_PASSWORD = 10;

/** The server normalizes with NFKC and counts characters, not UTF-16 units. */
const normalized = (value: string) => value.normalize('NFKC');
const length = (value: string) => [...normalized(value)].length;

export const loginSchema = z.object({
  username: z
    .string()
    .trim()
    .min(1, { error: 'required', abort: true })
    .min(3, { error: 'too_small', abort: true })
    .max(64, { error: 'too_big', abort: true })
    .regex(/^[A-Za-z0-9._-]+$/, { error: 'invalid_format' }),
  // Only the maximum: a short password is a wrong password, which the server counts.
  password: z.string().min(1, { error: 'required' }).max(MAX_PASSWORD, { error: 'too_big' }),
});

export const changePasswordSchema = z
  .object({
    currentPassword: z
      .string()
      .min(1, { error: 'required' })
      .max(MAX_PASSWORD, { error: 'too_big' }),
    newPassword: z.string().superRefine((value, context) => {
      const code: FormFieldCode | undefined =
        value === ''
          ? 'required'
          : length(value) < MIN_NEW_PASSWORD
            ? 'too_small'
            : length(value) > MAX_PASSWORD
              ? 'too_big'
              : undefined;
      if (code) context.addIssue({ code: 'custom', message: code });
    }),
    confirmPassword: z.string().min(1, { error: 'required' }),
  })
  .superRefine((values, context) => {
    const { currentPassword, newPassword, confirmPassword } = values;
    if (newPassword && normalized(newPassword) === normalized(currentPassword)) {
      context.addIssue({ code: 'custom', path: ['newPassword'], message: 'password_unchanged' });
    }
    if (confirmPassword && confirmPassword !== newPassword) {
      context.addIssue({
        code: 'custom',
        path: ['confirmPassword'],
        message: 'password_mismatch',
      });
    }
  });

export type LoginForm = z.infer<typeof loginSchema>;
export type ChangePasswordForm = z.infer<typeof changePasswordSchema>;

export type Validated<T> =
  | { readonly ok: true; readonly data: T }
  | { readonly ok: false; readonly errors: Partial<Record<keyof T, FormFieldCode>> };

/** The first problem of each field. */
export function validateForm<T>(schema: z.ZodType<T>, values: unknown): Validated<T> {
  const result = schema.safeParse(values);
  if (result.success) return { ok: true, data: result.data };
  const errors: Partial<Record<string, FormFieldCode>> = {};
  for (const issue of result.error.issues) {
    errors[String(issue.path[0])] ??= issue.message as FormFieldCode;
  }
  return { ok: false, errors: errors as Partial<Record<keyof T, FormFieldCode>> };
}
