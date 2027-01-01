// Who is signed in, for the whole web app. api-client owns the tokens and the session; this turns
// its events into screen state and makes sure nothing of one operator reaches the next.
import {
  ApiError,
  NetworkError,
  SignedOutError,
  SignOutUnconfirmedError,
  type ApiClient,
  type SessionEvent,
} from '@club/api-client';
import type { ChangePasswordForm, LoginForm } from '@club/ui-shared';
import { MutationCache, QueryCache, QueryClient } from '@tanstack/react-query';
import { createLiveConnection, type LiveConnection, type LiveOptions } from '../live/connection';
import type { CurrentOperator, OperatorState } from '../operator/context';
import { deviceLabel } from './deviceLabel';

/** Something to tell whoever is at the screen. Each is a key of the `auth` strings. */
export type Notice =
  | 'signedOut'
  | 'sessionEnded'
  | 'idleSignedOut'
  | 'endedInAnotherTab'
  | 'operatorChanged'
  | 'signOutFailed'
  | 'signOutUnconfirmed'
  | 'previousSignOutUnconfirmed'
  | 'temporaryExpired'
  | 'otherDevicesSignedOut';

export interface AuthSnapshot {
  readonly operator: OperatorState;
  /** Rises whenever the operator changes or signs out. Screens are rebuilt for each value. */
  readonly generation: number;
  /** Holds server data of this generation only. */
  readonly queryClient: QueryClient;
  readonly notice: Notice | undefined;
  readonly signingOut: boolean;
}

export type PasswordResult =
  | { readonly kind: 'changed' }
  /** The operator changed or signed out while waiting: show nothing. */
  | { readonly kind: 'stale' }
  /** No usable answer: the password may or may not have changed. */
  | { readonly kind: 'unknown' }
  | { readonly kind: 'refused'; readonly error: unknown; readonly afterUnknown: boolean };

const hasCode = (error: unknown, code: string) => error instanceof ApiError && error.code === code;

/** A command that may have been done although no good answer came back. */
const outcomeUnknown = (error: unknown) =>
  error instanceof NetworkError ||
  (error instanceof ApiError &&
    (error.status >= 500 || error.code === 'idempotency_request_in_progress'));

export class AuthStore {
  readonly client: ApiClient;
  /** Open while somebody is signed in. Absent in tests that give no socket. */
  readonly live: LiveConnection | undefined;
  readonly #listeners = new Set<() => void>();
  #snapshot: AuthSnapshot;
  /** Only the answer of the newest profile request is used. */
  #profileRequest = 0;
  #passwordUnknown = false;
  #focusContent = false;
  /** Set by the idle guard: whether a session that ends now ended for being idle (ADR 0021). */
  idleDue: (() => boolean) | undefined;

  constructor(client: ApiClient, live?: LiveOptions) {
    this.client = client;
    this.live = live && createLiveConnection(client.session, live);
    this.#snapshot = {
      operator: { status: 'loading' },
      generation: 0,
      queryClient: this.#newQueryClient(),
      notice: undefined,
      signingOut: false,
    };
    client.session.subscribe((event) => this.#onSession(event));
  }

  readonly subscribe = (listener: () => void) => {
    this.#listeners.add(listener);
    return () => void this.#listeners.delete(listener);
  };

  readonly getSnapshot = () => this.#snapshot;

  /** At app start, after a reload, and to try again after a failure. */
  async start(): Promise<void> {
    if (this.#snapshot.operator.status !== 'signed-in') {
      this.#set({ operator: { status: 'loading' } });
    }
    await this.#loadProfile();
  }

  /**
   * Asks the server who this is. Run now and then while the app is in use, so that a revoked session
   * returns to the sign-in screen and changed permissions reach the menu.
   */
  async check(): Promise<void> {
    const { status } = this.#snapshot.operator;
    if (status === 'signed-in') await this.#loadProfile();
    else if (status === 'error') await this.start();
  }

  /**
   * The idle time is over and the server could not say otherwise. The screen is cleared at once;
   * the server ends the session by its own clock, and the other tabs are told.
   */
  async endIdle(sessionId: string): Promise<void> {
    const shown = this.#snapshot.operator;
    if (shown.status !== 'signed-in' || shown.operator.sessionId !== sessionId) return;
    this.#newGeneration({ operator: { status: 'signed-out' }, notice: 'idleSignedOut' });
    await this.client.session.revoked(sessionId);
  }

  /** Throws what the server answered; the sign-in form explains it. */
  async login({ username, password }: LoginForm): Promise<void> {
    // Never sign in on top of a live session: the previous one would stay alive on the server.
    if (this.client.session.status === 'signed_in') await this.client.session.signOut();
    const { generation } = this.#snapshot;
    const label = deviceLabel(navigator.userAgent);
    const operator = await this.client.session.signIn({
      username,
      password,
      ...(label === undefined ? {} : { deviceLabel: label }),
    });
    // Another tab took over meanwhile: this answer may describe somebody else's session.
    if (this.#snapshot.generation !== generation) return this.#loadProfile();
    this.#profileRequest += 1;
    this.#focusContent = true;
    this.#newGeneration({ notice: undefined });
    this.#show(operator);
  }

  async logout(): Promise<void> {
    if (this.#snapshot.signingOut) return;
    const { generation } = this.#snapshot;
    this.#set({ signingOut: true, notice: undefined });
    const signedOut = () => this.client.session.status === 'signed_out';
    try {
      await this.client.session.signOut();
    } catch (error) {
      if (error instanceof SignOutUnconfirmedError) {
        this.#set({ notice: signedOut() ? 'signOutUnconfirmed' : 'previousSignOutUnconfirmed' });
      } else if (error instanceof SignedOutError) {
        if (!signedOut()) this.#set({ notice: 'operatorChanged' });
      } else if (this.#snapshot.generation === generation) {
        this.#set({ notice: 'signOutFailed' });
      }
    } finally {
      this.#set({ signingOut: false });
    }
  }

  async changePassword(
    { currentPassword, newPassword }: ChangePasswordForm,
    idempotencyKey: string,
  ): Promise<PasswordResult> {
    const { generation, operator } = this.#snapshot;
    if (operator.status !== 'signed-in') return { kind: 'stale' };
    const forced = operator.operator.mustChangePassword;
    const stale = () => this.#snapshot.generation !== generation;
    this.#set({ notice: undefined });
    try {
      await this.client.changePassword({ currentPassword, newPassword }, idempotencyKey);
    } catch (error) {
      if (stale() || error instanceof SignedOutError) return { kind: 'stale' };
      if (outcomeUnknown(error)) {
        this.#passwordUnknown = true;
        if (!forced) return { kind: 'unknown' };
        // For a forced change the profile says whether it happened.
        await this.#loadProfile();
        if (stale()) return { kind: 'stale' };
        const now = this.#snapshot.operator;
        if (now.status !== 'signed-in' || now.operator.mustChangePassword) {
          return { kind: 'unknown' };
        }
        return this.#passwordChanged();
      }
      if (hasCode(error, 'temporary_password_expired')) {
        await this.#expired();
        return { kind: 'stale' };
      }
      // Too many wrong passwords end the session on the server: find out now.
      void this.#loadProfile();
      return { kind: 'refused', error, afterUnknown: this.#passwordUnknown };
    }
    if (stale()) return { kind: 'stale' };
    const now = this.#snapshot.operator;
    if (now.status === 'signed-in') {
      // The server has confirmed it, so the app need not wait for the profile.
      this.#profileRequest += 1;
      this.#show({ ...now.operator, mustChangePassword: false });
    }
    void this.#loadProfile();
    return this.#passwordChanged();
  }

  /** True once after signing in or a forced change, so the new screen can take focus. */
  takeFocusRequest(): boolean {
    const wanted = this.#focusContent;
    this.#focusContent = false;
    return wanted;
  }

  dismissNotice(): void {
    this.#set({ notice: undefined });
  }

  #passwordChanged(): PasswordResult {
    this.#passwordUnknown = false;
    this.#set({ notice: 'otherDevicesSignedOut' });
    return { kind: 'changed' };
  }

  async #loadProfile(): Promise<void> {
    const { generation } = this.#snapshot;
    const request = (this.#profileRequest += 1);
    const stale = () =>
      this.#snapshot.generation !== generation || this.#profileRequest !== request;
    try {
      const operator = await this.client.request('get', '/auth/me');
      if (!stale()) this.#show(operator);
    } catch (error) {
      if (stale()) return;
      if (error instanceof SignedOutError) {
        // The session's own event has normally done this already.
        if (this.client.session.status === 'signed_out') {
          this.#set({ operator: { status: 'signed-out' } });
        }
        return;
      }
      if (hasCode(error, 'temporary_password_expired')) await this.#expired();
      // A failed background check changes nothing: the server still decides each request.
      if (stale() || this.#snapshot.operator.status === 'signed-in') return;
      this.#set({ operator: { status: 'error', error, retry: () => void this.start() } });
    }
  }

  async #expired(): Promise<void> {
    await this.logout();
    if (this.client.session.status === 'signed_out') this.#set({ notice: 'temporaryExpired' });
  }

  #show(operator: CurrentOperator): void {
    const shown = this.#snapshot.operator;
    if (shown.status === 'signed-in') {
      const same =
        shown.operator.id === operator.id && shown.operator.sessionId === operator.sessionId;
      if (!same) this.#newGeneration({});
      // Nothing new: no reason to draw everything again.
      else if (JSON.stringify(shown.operator) === JSON.stringify(operator)) return;
      // The forced change form is about to go. Asked for before the screen changes.
      else if (shown.operator.mustChangePassword && !operator.mustChangePassword) {
        this.#focusContent = true;
      }
    }
    this.#set({ operator: { status: 'signed-in', operator } });
  }

  #onSession(event: SessionEvent): void {
    if (event.type === 'signed_out') {
      const wasShown = this.#snapshot.operator.status === 'signed-in';
      // A first visit without a session is not one that "ended".
      const notice: Notice | undefined =
        event.reason === 'sign_out'
          ? 'signedOut'
          : !wasShown
            ? this.#snapshot.notice
            : this.idleDue?.()
              ? 'idleSignedOut'
              : event.reason === 'other_tab'
                ? 'endedInAnotherTab'
                : 'sessionEnded';
      this.#newGeneration({ operator: { status: 'signed-out' }, notice });
    } else if (event.type === 'replaced') {
      this.#newGeneration({ operator: { status: 'loading' }, notice: undefined });
      // After the session has finished changing.
      queueMicrotask(() => void this.#loadProfile());
    }
  }

  /** Drops every cached answer. Late ones land in the old cache, which nothing reads. */
  #newGeneration(change: Partial<AuthSnapshot>): void {
    this.#snapshot.queryClient.clear();
    this.#passwordUnknown = false;
    this.#set({
      ...change,
      generation: this.#snapshot.generation + 1,
      queryClient: this.#newQueryClient(),
    });
  }

  #newQueryClient(): QueryClient {
    const onError = (error: unknown) => {
      // The server says this operator may do less than the screen assumes.
      if (hasCode(error, 'forbidden') || hasCode(error, 'password_change_required')) {
        void this.check();
      }
    };
    return new QueryClient({
      queryCache: new QueryCache({ onError }),
      mutationCache: new MutationCache({ onError }),
      defaultOptions: {
        // api-client already retries. 'always': offline must fail, and nothing is queued.
        queries: { retry: false, networkMode: 'always' },
        mutations: { networkMode: 'always' },
      },
    });
  }

  #set(change: Partial<AuthSnapshot>): void {
    this.#snapshot = { ...this.#snapshot, ...change };
    // The server refuses the socket of an operator who must still change their password.
    const { operator } = this.#snapshot;
    if (operator.status === 'signed-in' && !operator.operator.mustChangePassword) {
      this.live?.start();
    } else {
      this.live?.stop();
    }
    for (const listener of this.#listeners) listener();
  }
}
