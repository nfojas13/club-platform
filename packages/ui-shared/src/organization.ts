// Form rules and choices for the organization and its branches, shared by web and mobile. The rules
// only spare the operator a round trip: the server checks everything again.
import { z } from 'zod';
import { LANGUAGES, resolveLanguage, type Language } from './i18n/index.js';
import { renameOperatorSchema, statusReasonSchema } from './operator-schemas.js';

/** The same rule as for a display name: trimmed, 1 to 100 characters, no control characters. */
const name = renameOperatorSchema.shape.displayName;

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
 * Old names that `Intl` still lists and the server's database may refuse (Debian keeps them in a
 * separate package), with the name in use now.
 */
const RENAMED_ZONES: Readonly<Record<string, string>> = {
  'Africa/Asmera': 'Africa/Asmara',
  'America/Buenos_Aires': 'America/Argentina/Buenos_Aires',
  'America/Catamarca': 'America/Argentina/Catamarca',
  'America/Cordoba': 'America/Argentina/Cordoba',
  'America/Godthab': 'America/Nuuk',
  'America/Indianapolis': 'America/Indiana/Indianapolis',
  'America/Jujuy': 'America/Argentina/Jujuy',
  'America/Louisville': 'America/Kentucky/Louisville',
  'America/Mendoza': 'America/Argentina/Mendoza',
  'Asia/Calcutta': 'Asia/Kolkata',
  'Asia/Katmandu': 'Asia/Kathmandu',
  'Asia/Rangoon': 'Asia/Yangon',
  'Asia/Saigon': 'Asia/Ho_Chi_Minh',
  'Atlantic/Faeroe': 'Atlantic/Faroe',
  'Europe/Kiev': 'Europe/Kyiv',
  'Pacific/Enderbury': 'Pacific/Kanton',
  'Pacific/Ponape': 'Pacific/Pohnpei',
  'Pacific/Truk': 'Pacific/Chuuk',
};

/**
 * The time zones this device knows, always with the current ones. Empty when the device cannot list
 * them: offer a text input then. The server has no list and may still refuse one of these.
 */
export function timeZoneChoices(...current: readonly string[]): string[] {
  const intl = Intl as { supportedValuesOf?: (key: 'timeZone') => string[] };
  const known = intl.supportedValuesOf?.('timeZone') ?? [];
  if (known.length === 0) return [];
  const offered = known.map((zone) => RENAMED_ZONES[zone] ?? zone);
  // `Intl` leaves UTC out of its list.
  return [...new Set([...offered, 'UTC', ...current])].sort();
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
