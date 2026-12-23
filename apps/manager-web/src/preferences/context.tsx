import { selectBranch, type Language, type components } from '@club/ui-shared';
import { createContext, useContext, useEffect, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { useOperator } from '../operator/context';
import { preferredLanguage } from './language';
import { readPreference, writePreference } from './storage';
import { useTheme, type Theme } from './theme';

interface Preferences {
  theme: Theme;
  setTheme: (theme: string) => void;
  language: Language;
  setLanguage: (language: string) => void;
  /** The branch the operator is working in; undefined if there is none. */
  branch: components['schemas']['Branch'] | undefined;
  setBranch: (branchId: string) => void;
}

const PreferencesContext = createContext<Preferences | undefined>(undefined);

export function PreferencesProvider({ children }: { children: ReactNode }) {
  const state = useOperator();
  const operator = state.status === 'signed-in' ? state.operator : undefined;
  const { i18n } = useTranslation();
  const { theme, setTheme } = useTheme();
  const [chosenLanguage, setChosenLanguage] = useState(() => readPreference('club.language'));
  const [chosenBranch, setChosenBranch] = useState(() => readPreference('club.branch'));

  const language = preferredLanguage(chosenLanguage, state);

  useEffect(() => {
    document.documentElement.lang = language;
    void i18n.changeLanguage(language);
  }, [i18n, language]);

  const value: Preferences = {
    theme,
    setTheme,
    language,
    setLanguage(next) {
      writePreference('club.language', next);
      setChosenLanguage(next);
    },
    branch: selectBranch(operator?.branches ?? [], chosenBranch),
    setBranch(branchId) {
      writePreference('club.branch', branchId);
      setChosenBranch(branchId);
    },
  };

  return <PreferencesContext.Provider value={value}>{children}</PreferencesContext.Provider>;
}

export function usePreferences(): Preferences {
  const value = useContext(PreferencesContext);
  if (!value) throw new Error('usePreferences needs PreferencesProvider');
  return value;
}
