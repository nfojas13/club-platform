import { resources } from '@club/ui-shared';
import { act, fireEvent, render, screen } from '@testing-library/react';
import axe from 'axe-core';
import { I18nextProvider } from 'react-i18next';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createI18n } from '../i18n';
import { ACTIVATE_WAIT_MS, UPDATE_CHECK_MS } from './serviceWorker';
import { UpdateNotice } from './UpdateNotice';

class Worker extends EventTarget {
  readonly postMessage = vi.fn();
  constructor(public state: ServiceWorkerState) {
    super();
  }
  become(state: ServiceWorkerState) {
    this.state = state;
    this.dispatchEvent(new Event('statechange'));
  }
}

class Registration extends EventTarget {
  installing: Worker | null = null;
  waiting: Worker | null = null;
  readonly update = vi.fn(() => Promise.resolve());
  /** What the browser does when the server has a new version. */
  install() {
    const worker = new Worker('installing');
    this.installing = worker;
    this.dispatchEvent(new Event('updatefound'));
    this.installing = null;
    this.waiting = worker;
    worker.become('installed');
    return worker;
  }
}

const reload = vi.fn();
let registration: Registration;

beforeEach(() => {
  vi.useFakeTimers();
  reload.mockReset();
  registration = new Registration();
  Object.defineProperty(navigator, 'serviceWorker', {
    configurable: true,
    value: { ready: Promise.resolve(registration) },
  });
});
afterEach(() => {
  vi.useRealTimers();
  Reflect.deleteProperty(navigator, 'serviceWorker');
});

const pass = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));

async function open(language: 'en' | 'fil' = 'en') {
  const view = render(
    <I18nextProvider i18n={createI18n(language)}>
      <input aria-label="field" />
      <UpdateNotice reload={reload} />
    </I18nextProvider>,
  );
  await pass(0);
  return view;
}

const button = () => screen.queryByRole('button', { name: resources.en.common.reload });
const press = () => fireEvent.click(button()!);

describe('new version notice', () => {
  it('says nothing while there is no new version', async () => {
    await open();
    expect(screen.getByRole('status').textContent).toBe('');
  });

  it('offers a version that appears, without reloading or taking focus', async () => {
    await open();
    screen.getByRole('textbox').focus();
    const worker = await act(() => Promise.resolve(registration.install()));
    expect(screen.getByRole('status').textContent).toContain(resources.en.shell.updateReady);
    expect(document.activeElement).toBe(screen.getByRole('textbox'));
    await pass(24 * 60 * 60_000);
    expect(worker.postMessage).not.toHaveBeenCalled();
    expect(reload).not.toHaveBeenCalled();
  });

  it('offers a version that was already waiting, in Filipino', async () => {
    registration.waiting = new Worker('installed');
    await open('fil');
    expect(screen.getByText(resources.fil.shell.updateReady)).toBeTruthy();
    expect(screen.getByRole('button', { name: resources.fil.common.reload })).toBeTruthy();
  });

  it('takes the new version into use on request, then reloads once', async () => {
    await open();
    const worker = await act(() => Promise.resolve(registration.install()));
    press();
    fireEvent.click(screen.getByRole('button', { name: resources.en.shell.updateReloading }));
    expect(worker.postMessage).toHaveBeenCalledExactlyOnceWith({ type: 'SKIP_WAITING' });
    expect(reload).not.toHaveBeenCalled();
    await act(() => Promise.resolve(worker.become('activating')));
    await act(() => Promise.resolve(worker.become('activated')));
    await pass(ACTIVATE_WAIT_MS);
    expect(reload).toHaveBeenCalledOnce();
  });

  it('reloads anyway when the new version does not answer', async () => {
    registration.waiting = new Worker('installed');
    await open();
    press();
    await pass(ACTIVATE_WAIT_MS);
    expect(reload).toHaveBeenCalledOnce();
  });

  it('does not reload when another tab takes the version into use, but still can', async () => {
    await open();
    const worker = await act(() => Promise.resolve(registration.install()));
    registration.waiting = null;
    await act(() => Promise.resolve(worker.become('activated')));
    expect(reload).not.toHaveBeenCalled();
    press();
    expect(reload).toHaveBeenCalledOnce();
    expect(worker.postMessage).not.toHaveBeenCalled();
  });

  it('keeps checking in a tab that stays open, also after a check fails', async () => {
    registration.update.mockRejectedValue(new Error('offline'));
    const view = await open();
    expect(registration.update).toHaveBeenCalledTimes(1);
    await pass(UPDATE_CHECK_MS * 2);
    expect(registration.update).toHaveBeenCalledTimes(3);
    await act(() => Promise.resolve(window.dispatchEvent(new Event('online'))));
    expect(registration.update).toHaveBeenCalledTimes(4);
    view.unmount();
    await pass(UPDATE_CHECK_MS);
    expect(registration.update).toHaveBeenCalledTimes(4);
  });

  it('has no accessibility violations', async () => {
    registration.waiting = new Worker('installed');
    await open();
    vi.useRealTimers();
    const result = await axe.run(document.body, {
      rules: { 'color-contrast': { enabled: false }, region: { enabled: false } },
    });
    expect(result.violations).toEqual([]);
  });
});
