import { resources } from '@club/ui-shared';
import { renderToString } from 'react-dom/server';
import { createMemoryRouter } from 'react-router';
import { expect, it, vi } from 'vitest';
import { App } from './App';
import { routes } from './routes';

// The browser-only hook has nothing to say to the server renderer used here.
vi.mock('../lib/useOnline', () => ({ useOnline: () => true }));

// renderToString runs no effects, so it shows what the very first render shows.
it('renders in the chosen language from the first render on', () => {
  localStorage.setItem('club.language', 'fil');
  const router = createMemoryRouter(routes);
  const html = renderToString(<App router={router} operator={{ status: 'signed-out' }} />);
  expect(html).toContain(resources.fil.shell.signedOutTitle);
  expect(html).not.toContain(resources.en.shell.signedOutTitle);
});
