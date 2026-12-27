// Form rules and choices for the organization and its branches, shared by web and mobile. The rules
// only spare the operator a round trip: the server checks everything again.
import { WEB_IDLE_SIGN_OUT } from '@club/contracts';
import { z } from 'zod';
import { LANGUAGES, resolveLanguage, type Language } from './i18n/index.js';
import { nameSchema as name, statusReasonSchema } from './operator-schemas.js';

export const branchNameSchema = z.object({ name });

export const createBranchSchema = z.object({
  code: z
    .string()
    .trim()
    .min(1, { error: 'required', abort: true })
    .min(2, { error: 'too_small', abort: true })
    .max(16, { error: 'too_big', abort: true })
    .regex(/^[A-Z0-9][A-Z0-9_-]*$/, { error: 'invalid_format' }),
  name,
});

/** Whether the zone exists is decided by the server. This is only its shape. */
export const organizationSchema = z.object({
  name,
  timeZone: z
    .string()
    .trim()
    .min(1, { error: 'required', abort: true })
    .max(64, { error: 'too_big', abort: true })
    .regex(/^[A-Za-z0-9_+/-]+$/, { error: 'invalid_format' }),
});

/** Typed text: whole minutes within the server's bounds. Only an Owner changes it (ADR 0021). */
export const webIdleSignOutSchema = z.object({
  webIdleSignOutMinutes: z
    .string()
    .trim()
    .min(1, { error: 'required', abort: true })
    .regex(/^\d+$/, { error: 'invalid_format', abort: true })
    .superRefine((value, context) => {
      const minutes = Number(value);
      if (minutes < WEB_IDLE_SIGN_OUT.minMinutes) {
        context.addIssue({ code: 'custom', message: 'too_small' });
      } else if (minutes > WEB_IDLE_SIGN_OUT.maxMinutes) {
        context.addIssue({ code: 'custom', message: 'too_big' });
      }
    }),
});

/** Why a branch is archived. It may be left empty; otherwise it goes to the audit log. */
export const archiveBranchSchema = z.object({
  reason: z
    .string()
    .trim()
    .superRefine((value, context) => {
      // Not a union with the empty string: that would lose the field code.
      const issue =
        value === ''
          ? undefined
          : statusReasonSchema.shape.reason.safeParse(value).error?.issues[0];
      if (issue) context.addIssue({ code: 'custom', message: issue.message });
    }),
});

/**
 * The server's list (GET /time-zones) with the values that must still show: the stored zone may be
 * one the server no longer lists.
 */
export function timeZoneChoices(
  listed: readonly string[],
  ...current: readonly string[]
): string[] {
  return [...new Set([...listed, ...current])].sort();
}

export interface LocaleChoice {
  readonly locale: string;
  /** Absent for a stored locale of a language we do not have. */
  readonly language?: Language;
}

/** One choice per language of the apps. A new choice keeps the region of the current locale. */
export function localeChoices(current: string): LocaleChoice[] {
  const [base = '', region] = current.split('-');
  const currentLanguage = resolveLanguage(current);
  const known = currentLanguage !== 'en' || base === 'en';
  const choices: LocaleChoice[] = LANGUAGES.map((language) => ({
    language,
    locale:
      known && language === currentLanguage
        ? current
        : [language, region].filter(Boolean).join('-'),
  }));
  return known ? choices : [{ locale: current }, ...choices];
}
