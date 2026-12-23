import { ApiError, NetworkError } from '@club/api-client';
import { resources } from '@club/ui-shared';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import axe from 'axe-core';
import type { ReactElement } from 'react';
import { I18nextProvider } from 'react-i18next';
import { describe, expect, it, vi } from 'vitest';
import { createI18n } from '../i18n';
import { EmptyState, ErrorState, LoadingState, NoPermissionState, OfflineState } from './states';

const show = (element: ReactElement) =>
  render(<I18nextProvider i18n={createI18n()}>{element}</I18nextProvider>);

const { common, errors, shell } = resources.en;

describe('shared states', () => {
  it('announces loading', () => {
    show(<LoadingState />);
    expect(screen.getByRole('status').textContent).toBe(common.loading);
  });

  it('shows empty and no permission', () => {
    show(
      <>
        <EmptyState />
        <NoPermissionState />
      </>,
    );
    expect(screen.getByText(common.empty)).toBeTruthy();
    expect(screen.getByText(common.noPermission)).toBeTruthy();
  });

  it.each([
    ['empty', <EmptyState key="empty" />, common.empty],
    ['no permission', <NoPermissionState key="none" />, common.noPermission],
  ])('announces %s, which can replace loading', (_name, element, text) => {
    show(element);
    expect(screen.getByRole('status').textContent).toContain(text);
  });

  it('translates the problem code, never the server text, and retries', async () => {
    const retry = vi.fn();
    const error = new ApiError(500, {
      type: 'about:blank',
      title: 'SERVER TEXT',
      status: 500,
      code: 'internal_error',
    });
    show(<ErrorState error={error} onRetry={retry} />);
    expect(screen.getByRole('alert').textContent).toContain(errors.problem.internal_error);
    expect(screen.queryByText('SERVER TEXT')).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: common.retry }));
    expect(retry).toHaveBeenCalledOnce();
  });

  it('shows the offline state for a network failure', () => {
    show(<ErrorState error={new NetworkError('offline')} />);
    expect(screen.getByText(shell.offlineTitle)).toBeTruthy();
  });

  it('shows no permission for a 403 the menu did not prevent', () => {
    const error = new ApiError(403, {
      type: 'about:blank',
      title: 'x',
      status: 403,
      code: 'forbidden',
    });
    show(<ErrorState error={error} />);
    expect(screen.getByText(common.noPermission)).toBeTruthy();
  });

  it('passes the automated accessibility check', async () => {
    show(
      <main>
        <h1>x</h1>
        <LoadingState />
        <EmptyState />
        <NoPermissionState />
        <OfflineState onRetry={() => {}} />
        <ErrorState onRetry={() => {}} />
      </main>,
    );
    const result = await axe.run(document.body, {
      rules: { 'color-contrast': { enabled: false } },
    });
    expect(result.violations.map((v) => v.id)).toEqual([]);
  });
});
