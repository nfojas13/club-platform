import { useEffect, useState } from 'react';
import { readPreference, writePreference } from './storage';

export const THEMES = ['system', 'light', 'dark'] as const;
export type Theme = (typeof THEMES)[number];

const isTheme = (value: unknown): value is Theme => THEMES.includes(value as Theme);

/** The chosen theme, applied to <html>. "system" follows the device, also while running. */
export function useTheme() {
  const [theme, setTheme] = useState<Theme>(() => {
    const stored = readPreference('club.theme');
    return isTheme(stored) ? stored : 'system';
  });

  useEffect(() => {
    // jsdom and very old browsers have no matchMedia.
    const device = window.matchMedia?.('(prefers-color-scheme: dark)');
    const apply = () => {
      const dark = theme === 'dark' || (theme === 'system' && device?.matches === true);
      document.documentElement.classList.toggle('dark', dark);
    };
    apply();
    device?.addEventListener('change', apply);
    return () => device?.removeEventListener('change', apply);
  }, [theme]);

  return {
    theme,
    setTheme: (next: string) => {
      if (!isTheme(next)) return;
      writePreference('club.theme', next);
      setTheme(next);
    },
  };
}
