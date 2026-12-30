import {
  DEFAULT_LANGUAGE,
  NAMESPACES,
  resources,
  type Language,
  type Resources,
} from '@club/ui-shared';
import { createInstance, type i18n as I18n } from 'i18next';
import { initReactI18next, useTranslation } from 'react-i18next';

declare module 'i18next' {
  interface CustomTypeOptions {
    defaultNS: 'common';
    resources: Resources;
  }
}

/** `language` is what the first render shows; PreferencesProvider changes it afterwards. */
export function createI18n(language: Language = DEFAULT_LANGUAGE): I18n {
  const i18n = createInstance();
  void i18n.use(initReactI18next).init({
    resources,
    ns: NAMESPACES,
    defaultNS: 'common',
    lng: language,
    fallbackLng: 'en',
    // React escapes text itself.
    interpolation: { escapeValue: false },
    initAsync: false,
  });
  return i18n;
}

/** `t` for the shell: `t('save')` is from common, other namespaces are written `shell:home`. */
export const useT = () =>
  useTranslation([
    'common',
    'shell',
    'errors',
    'auth',
    'members',
    'hosts',
    'operators',
    'permissionSets',
    'organization',
  ]);
