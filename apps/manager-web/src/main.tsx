import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { createBrowserRouter } from 'react-router';
import { App } from './app/App';
import { routes } from './app/routes';
import type { OperatorState } from './operator/context';
import './styles.css';

// P1-25 replaces this with the state of the real session.
let operator: OperatorState = { status: 'signed-out' };
if (__SAMPLE_PROFILE__) {
  operator = (await import('./dev/sampleProfile')).sampleOperator;
}

const root = document.getElementById('root');
if (!root) throw new Error('No #root element');
createRoot(root).render(
  <StrictMode>
    <App router={createBrowserRouter(routes)} operator={operator} />
  </StrictMode>,
);
