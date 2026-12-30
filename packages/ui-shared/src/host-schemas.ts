// Form rules for seats, host groups and a branch's PC settings, shared by web and mobile. They
// only spare the operator a round trip: the server checks everything again, and also refuses a
// staff unlock code that is too easy to guess.
import { z } from 'zod';
import type { FormFieldCode } from './auth-schemas.js';
import { nameSchema } from './operator-schemas.js';

/** A whole number typed as text. With `empty`, an empty field means "none" (null). */
function wholeNumber(min: number, max: number, empty = false) {
  return z
    .string()
    .trim()
    .transform((value, context): number | null => {
      if (value === '' && empty) return null;
      const code: FormFieldCode | undefined =
        value === ''
          ? 'required'
          : !/^\d+$/.test(value)
            ? 'invalid_format'
            : Number(value) < min
              ? 'too_small'
              : Number(value) > max
                ? 'too_big'
                : undefined;
      if (!code) return Number(value);
      context.addIssue({ code: 'custom', message: code });
      return z.NEVER;
    });
}

export const hostGroupNameSchema = z.object({ name: nameSchema });

export const stationSchema = z.object({
  number: wholeNumber(1, 9999),
  name: nameSchema,
  /** Empty: no trial release. */
  trialReleaseMinutes: wholeNumber(1, 60, true),
});

export const offlineTimeoutSchema = z.object({ offlineTimeoutSeconds: wholeNumber(60, 600) });

export const staffCodeSchema = z.object({
  // Not trimmed: what is typed here is what has to be typed at the PC.
  staffCode: z.string().superRefine((value, context) => {
    const length = [...value].length;
    const code: FormFieldCode | undefined =
      value === '' ? 'required' : length < 8 ? 'too_small' : length > 64 ? 'too_big' : undefined;
    if (code) context.addIssue({ code: 'custom', message: code });
  }),
});
