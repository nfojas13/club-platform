/**
 * The strings, in the shape i18next takes: `init({ resources, ns: NAMESPACES, fallbackLng: 'en' })`,
 * with `{{name}}` placeholders. There is one file per feature and language. `en` defines the keys;
 * each `fil` file is typed against it, so a missing or extra key fails typecheck, and
 * i18n.test.ts fails for empty strings and different placeholders.
 *
 * React escapes text itself, so also init with `interpolation: { escapeValue: false }`; otherwise a
 * name with `&` or `<` shows as an HTML entity. Never put these strings into `innerHTML`.
 *
 * No plural forms yet: Hermes has no `Intl.PluralRules`, so write "Operators: {{count}}".
 */
import type { KnownFieldProblemCode, KnownProblemCode } from '@club/contracts';
import { en } from './locales/en/index.js';
import { fil } from './locales/fil/index.js';

export type Resources = typeof en;
export type Namespace = keyof Resources;
export type Language = 'en' | 'fil';

export const resources: Readonly<Record<Language, Resources>> = { en, fil };
export const LANGUAGES: readonly Language[] = ['en', 'fil'];
export const DEFAULT_LANGUAGE: Language = 'en';
export const NAMESPACES = Object.keys(en) as Namespace[];

/** Maps a locale tag (organization default or device) to a language we have. */
export function resolveLanguage(locale: string | undefined): Language {
  const base = locale?.split(/[-_]/)[0]?.toLowerCase();
  // Devices may report Filipino as Tagalog.
  return base === 'fil' || base === 'tl' ? 'fil' : DEFAULT_LANGUAGE;
}

/** The i18next key for a problem `code` from the API, or a general one for a newer code. */
export function problemMessageKey(code: string) {
  return Object.hasOwn(en.errors.problem, code)
    ? (`errors:problem.${code as KnownProblemCode}` as const)
    : ('errors:unknown' as const);
}

/** The same for the code of one invalid field. */
export function fieldProblemMessageKey(code: string) {
  return Object.hasOwn(en.errors.field, code)
    ? (`errors:field.${code as KnownFieldProblemCode}` as const)
    : ('errors:unknownField' as const);
}
