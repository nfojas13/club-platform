import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { createBrowserRouter } from 'react-router';
import { App } from './app/App';
import { routes } from './app/routes';
import { createWebClient } from './auth/client';
import { AuthStore } from './auth/store';
import { browserLiveOptions } from './live/connection';
import './styles.css';

const root = document.getElementById('root');
if (!root) throw new Error('No #root element');
const router = createBrowserRouter(routes);

// Made-up data for working on screens without a server; only when asked for. See the README.
let app;
if (__SAMPLE_PROFILE__) {
  const { sampleOperator } = await import('./dev/sampleProfile');
  app = <App router={router} operator={sampleOperator} />;
} else {
  const auth = new AuthStore(createWebClient(), browserLiveOptions());
  void auth.start();
  app = <App router={router} auth={auth} />;
}
createRoot(root).render(<StrictMode>{app}</StrictMode>);
