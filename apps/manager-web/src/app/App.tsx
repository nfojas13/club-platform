import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { useState } from 'react';
import { I18nextProvider } from 'react-i18next';
import type { DataRouter } from 'react-router';
import { RouterProvider } from 'react-router/dom';
import { createI18n } from '../i18n';
import { OperatorProvider, type OperatorState } from '../operator/context';
import { PreferencesProvider } from '../preferences/context';
import { preferredLanguage } from '../preferences/language';
import { readPreference } from '../preferences/storage';

export function App({ router, operator }: { router: DataRouter; operator: OperatorState }) {
  const [i18n] = useState(() =>
    createI18n(preferredLanguage(readPreference('club.language'), operator)),
  );
  const [queryClient] = useState(() => new QueryClient());
  return (
    <QueryClientProvider client={queryClient}>
      <I18nextProvider i18n={i18n}>
        <OperatorProvider value={operator}>
          <PreferencesProvider>
            <RouterProvider router={router} />
          </PreferencesProvider>
        </OperatorProvider>
      </I18nextProvider>
    </QueryClientProvider>
  );
}
