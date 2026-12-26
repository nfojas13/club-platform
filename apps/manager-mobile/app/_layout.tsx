import { resolveLanguage } from '@club/ui-shared';
import { focusManager, QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { useLocales } from 'expo-localization';
import { DarkTheme, DefaultTheme, Stack, ThemeProvider } from 'expo-router';
import { StatusBar } from 'expo-status-bar';
import { useEffect, useState } from 'react';
import { I18nextProvider } from 'react-i18next';
import { AppState, useColorScheme } from 'react-native';
import { colorsFor } from '../src/components/colors';
import { createI18n } from '../src/i18n';

export default function RootLayout() {
  const scheme = useColorScheme();
  const colors = colorsFor(scheme);
  const language = resolveLanguage(useLocales()[0]?.languageTag);
  const [i18n] = useState(() => createI18n(language));
  const [queryClient] = useState(() => new QueryClient());
  const base = scheme === 'dark' ? DarkTheme : DefaultTheme;

  useEffect(() => void i18n.changeLanguage(language), [i18n, language]);
  // Nothing is polled while the app is in the background.
  useEffect(() => {
    const subscription = AppState.addEventListener('change', (state) =>
      focusManager.setFocused(state === 'active'),
    );
    return () => subscription.remove();
  }, []);

  return (
    <I18nextProvider i18n={i18n}>
      <QueryClientProvider client={queryClient}>
        <ThemeProvider
          value={{
            ...base,
            colors: {
              ...base.colors,
              primary: colors.accent,
              background: colors.background,
              card: colors.surface,
              text: colors.text,
              border: colors.border,
            },
          }}
        >
          <Stack screenOptions={{ headerShown: false }} />
          <StatusBar style="auto" />
        </ThemeProvider>
      </QueryClientProvider>
    </I18nextProvider>
  );
}
