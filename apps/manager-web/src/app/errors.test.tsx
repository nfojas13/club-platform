import { resources } from '@club/ui-shared';
import { render, screen } from '@testing-library/react';
import { createMemoryRouter, type RouteObject } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from './App';
import { routes } from './routes';

const { errors, shell } = resources.fil;

function Broken(): never {
  throw new Error('secret detail');
}

/** The real routes with one element replaced by one that throws. */
function breaking(path: string | undefined, list: RouteObject[] = routes): RouteObject[] {
  return list.map((route) => {
    if (route.path === path && route.element) return { ...route, element: <Broken /> };
    if (!route.children) return route;
    return { ...route, children: breaking(path, route.children) };
  });
}

function open(broken: RouteObject[]) {
  localStorage.setItem('club.language', 'fil');
  const router = createMemoryRouter(broken, { initialEntries: ['/branches'] });
  render(<App router={router} operator={{ status: 'signed-out' }} />);
}

function expectTranslatedError() {
  expect(screen.getByRole('alert').textContent).toContain(shell.errorTitle);
  expect(screen.getByRole('alert').textContent).toContain(errors.unknown);
  expect(screen.getByRole('main')).toBeTruthy();
  expect(document.body.textContent).not.toMatch(/secret detail|Unexpected Application Error/);
}

beforeEach(() => {
  // React and the router report the thrown error; that is expected here.
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => vi.restoreAllMocks());

describe('a crash', () => {
  it('in a screen keeps the frame and is explained in the chosen language', () => {
    const operator = {
      status: 'signed-in' as const,
      operator: {
        id: 'o',
        username: 'ana',
        displayName: 'Ana',
        mustChangePassword: false,
        sessionId: 's',
        organization: {
          name: 'Club',
          currency: 'PHP',
          timeZone: 'Asia/Manila',
          defaultLocale: 'fil-PH',
        },
        branches: [],
        permissions: [],
      },
    };
    const router = createMemoryRouter(breaking('/branches'), { initialEntries: ['/branches'] });
    render(<App router={router} operator={operator} />);
    expectTranslatedError();
    expect(screen.getByRole('navigation', { name: shell.navigation })).toBeTruthy();
  });

  it('in the shell itself is explained in the chosen language too', () => {
    // The root route is the one without a path that has the frame as its element.
    open([{ ...routes[0]!, element: <Broken /> }]);
    expectTranslatedError();
    expect(screen.queryByRole('navigation')).toBeNull();
  });
});
