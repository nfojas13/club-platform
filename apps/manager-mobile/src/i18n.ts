import { NAMESPACES, resources, type Language, type Resources } from '@club/ui-shared';
import { createInstance } from 'i18next';
import { initReactI18next, useTranslation } from 'react-i18next';

declare module 'i18next' {
  interface CustomTypeOptions {
    defaultNS: 'common';
    resources: Resources;
  }
}

export function createI18n(language: Language) {
  const i18n = createInstance();
  void i18n.use(initReactI18next).init({
    resources,
    ns: NAMESPACES,
    defaultNS: 'common',
    lng: language,
    fallbackLng: 'en',
    // React Native shows text as it is.
    interpolation: { escapeValue: false },
    initAsync: false,
  });
  return i18n;
}

export const useT = () => useTranslation(['common', 'shell', 'errors', 'serverStatus', 'tabs']);
