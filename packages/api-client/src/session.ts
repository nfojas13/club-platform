// Who is signed in. Every change of the session (refresh, sign-in, sign-out) runs one at a time,
// across tabs too, so a late answer can never overwrite a newer one.
import type {
  CurrentOperator,
  LoginRequest,
  LoginResponse,
  MobileLoginResponse,
  MobileRefreshRequest,
  MobileRefreshResponse,
  ParameterCsrfHeader,
  RefreshResponse,
} from '@club/contracts';
import { NetworkError, SignedOutError, SignOutUnconfirmedError, StorageError } from './errors.js';
import { apiError, type Reply, type Send } from './http.js';
import { sessionIdOf } from './jwt.js';
import {
  sleep,
  type Clock,
  type RefreshLock,
  type RefreshTokenStore,
  type SessionChannel,
} from './platform.js';

export type AuthMode =
  | { platform: 'web'; lock: RefreshLock; channel?: SessionChannel }
  | { platform: 'mobile'; tokenStore: RefreshTokenStore };

export type SessionStatus = 'unknown' | 'signed_in' | 'signed_out';

export type SessionEvent =
  | { type: 'signed_in' }
  | { type: 'signed_out'; reason: 'sign_out' | 'refused' | 'revoked' | 'other_tab' }
  /** Another sign-in took over, here or in another tab: drop everything cached and load anew. */
  | { type: 'replaced' };

type SignedOutReason = Extract<SessionEvent, { type: 'signed_out' }>['reason'];

interface Access {
  readonly token: string;
  readonly expiresAt: string;
}

const CSRF: ParameterCsrfHeader = 'club-web';
/**
 * The server accepts a replaced refresh token once, for 5 s on web and 10 s on mobile; after that,
 * presenting it ends the session. So a lost answer is repeated only if it was lost soon enough after
 * sending for the repeat to arrive inside that window. A refresh has the normal request timeout:
 * giving up sooner would throw away the new token of a server that was only slow. A later call may
 * still present the old token: if the server never got the first one, that is the way back.
 */
const REPEAT_REFRESH_WITHIN_MS = { web: 4000, mobile: 8500 } as const;
const LOST_REFRESH_DELAY_MS = 500;
const MAX_RATE_LIMIT_WAITS = 2;
const MAX_RATE_LIMIT_SECONDS = 30;
const SOCKET_EXPIRY_MARGIN_MS = 60_000;

export class Session {
  readonly #send: Send;
  readonly #mode: AuthMode;
  readonly #clock: Clock;
  readonly #listeners = new Set<(event: SessionEvent) => void>();
  #status: SessionStatus = 'unknown';
  #access: Access | undefined;
  #sessionId: string | undefined;
  /** Rises when the session ends or is replaced; a call made before must not continue after. */
  #epoch = 0;
  /** A rotated mobile refresh token that the store refused to take. */
  #unsaved: string | undefined;
  #refreshing: Promise<string> | undefined;
  #queue: Promise<unknown> = Promise.resolve();

  constructor(send: Send, mode: AuthMode, clock: Clock) {
    this.#send = send;
    this.#mode = mode;
    this.#clock = clock;
    if (mode.platform === 'web') mode.channel?.listen((message) => this.#onMessage(message));
  }

  get status(): SessionStatus {
    return this.#status;
  }

  /**
   * Rises whenever the session ends or changes. Read it before a command, and after the answer
   * write nothing to caches or the screen if it is different: that answer was another operator's.
   */
  get epoch(): number {
    return this.#epoch;
  }

  subscribe(listener: (event: SessionEvent) => void): () => void {
    this.#listeners.add(listener);
    return () => void this.#listeners.delete(listener);
  }

  /** At app start and after a reload. Throws when the server cannot be asked: that is not signed out. */
  async restore(): Promise<'signed_in' | 'signed_out'> {
    if (this.#status === 'signed_out') this.#status = 'unknown';
    try {
      await this.accessToken();
      return 'signed_in';
    } catch (error) {
      if (error instanceof SignedOutError) return 'signed_out';
      throw error;
    }
  }

  /**
   * Not retried: a failed sign-in counts towards the lockout. To change operator, call `signOut`
   * first: a sign-in on top leaves the previous session alive on the server.
   */
  signIn(credentials: LoginRequest): Promise<CurrentOperator> {
    return this.#exclusive(async () => {
      const path = this.#mode.platform === 'web' ? '/auth/login' : '/auth/mobile/login';
      const reply = await this.#send('post', path, { body: credentials });
      if (reply.status !== 200) throw apiError(reply);
      const body = reply.body as LoginResponse | MobileLoginResponse;
      if (typeof body?.accessToken !== 'string') throw new NetworkError('bad_response');
      if (this.#mode.platform === 'mobile') {
        const pending = this.#unsaved;
        try {
          await this.#save((body as MobileLoginResponse).refreshToken);
        } catch (error) {
          // The sign-in failed, so this token must not come back in a later refresh.
          // One that was already waiting belongs to the session that stays.
          this.#unsaved = pending;
          throw error;
        }
      }
      const takeover = this.#status === 'signed_in';
      this.#forget();
      this.#adopt(body.accessToken, body.accessTokenExpiresAt, takeover);
      this.#post({ type: 'signed_in' });
      return body.operator;
    });
  }

  /**
   * Ends the session that is signed in NOW. It refreshes first, always: every 401 of logout clears
   * the web cookie, so sending an expired token would leave a live session that nothing can end.
   *
   * Rejects, still signed in, when the server cannot be reached. Rejects with
   * `SignedOutError`, without calling logout, if another sign-in took over before its turn came.
   *
   * After a 401 from logout it refreshes and tries once more. `SignOutUnconfirmedError` (the local
   * session is dropped, the server's may have survived): on web, any failure from then on; on mobile,
   * only when that refresh is refused. Other failures on mobile, a second 401 from logout included,
   * reject as they are (`ApiError`, `NetworkError`) and leave the operator signed in.
   */
  signOut(): Promise<void> {
    const epoch = this.#epoch;
    const sessionId = this.#sessionId;
    const stillAsked = () => {
      const other = sessionId !== undefined && this.#sessionId !== sessionId;
      if (this.#epoch !== epoch || other) throw new SignedOutError();
    };
    return this.#exclusive(async () => {
      if (this.#status === 'signed_out') return;
      stillAsked();
      let logoutRefused = false;
      try {
        let reply = await this.#logout(stillAsked);
        if (reply.status === 401) {
          logoutRefused = true;
          reply = await this.#logout(stillAsked);
        }
        if (reply.status !== 204) throw apiError(reply);
      } catch (error) {
        const ended = error instanceof SignedOutError;
        // On web that 401 took the cookie with it, so nothing here can finish the job.
        if (logoutRefused && (ended || this.#mode.platform === 'web')) {
          if (this.#epoch === epoch) await this.#end('refused');
          throw new SignOutUnconfirmedError();
        }
        // The refresh before any logout was refused: the session is over already.
        if (ended && this.status === 'signed_out') return;
        throw error;
      }
      await this.#end('sign_out');
    });
  }

  /** The current access token, refreshing when there is none. */
  accessToken(): Promise<string> {
    return this.refreshAfter(undefined);
  }

  /**
   * A token newer than `stale` (one the server answered 401 to). Any number of callers share one
   * refresh, and a caller that arrives after it finished gets its token without another.
   */
  refreshAfter(stale: string | undefined): Promise<string> {
    const usable = (): string | undefined => {
      if (this.#status === 'signed_out') throw new SignedOutError();
      return this.#access?.token === stale ? undefined : this.#access?.token;
    };
    try {
      const token = usable();
      if (token !== undefined) return Promise.resolve(token);
    } catch (error) {
      return Promise.reject(error as Error);
    }
    if (this.#refreshing === undefined) {
      const job: Promise<string> = this.#exclusive(
        async () => usable() ?? (await this.#refresh()),
      ).finally(() => {
        if (this.#refreshing === job) this.#refreshing = undefined;
      });
      this.#refreshing = job;
    }
    return this.#refreshing;
  }

  /** The password change replaced the token's `auth_version`: get a new one before anything else. */
  async renew(): Promise<void> {
    this.#access = undefined;
    // A failure here is not the failure of the change; the next call refreshes again.
    await this.accessToken().catch(() => undefined);
  }

  /** The token to open a socket with. A socket cannot answer 401, so renew one about to expire. */
  socketToken(): Promise<string> {
    const access = this.#access;
    if (access === undefined) return this.accessToken();
    const expiring = Date.parse(access.expiresAt) - this.#clock.now() < SOCKET_EXPIRY_MARGIN_MS;
    return expiring ? this.refreshAfter(access.token) : Promise.resolve(access.token);
  }

  /**
   * A token newer than `sent`, for a socket whose server refuses that one or says it is about to
   * expire. The server's word counts here, not this device's clock.
   */
  socketTokenAfter(sent: string): Promise<string> {
    return this.refreshAfter(sent);
  }

  /** The server said, over the socket, that this session is revoked. */
  revoked(sessionId: string): Promise<void> {
    return this.#exclusive(async () => {
      // Ignore a late event about an earlier sign-in.
      if (this.#status !== 'signed_in') return;
      if (this.#sessionId === undefined || this.#sessionId === sessionId) {
        await this.#end('revoked');
      }
    });
  }

  async #logout(stillAsked: () => void): Promise<Reply> {
    this.#access = undefined;
    const token = await this.#refresh(true);
    // The shared cookie may have turned out to be someone else's.
    stillAsked();
    return this.#send('post', '/auth/logout', {
      headers: { Authorization: `Bearer ${token}`, ...this.#csrfHeader() },
    });
  }

  #csrfHeader(): Record<string, string> {
    return this.#mode.platform === 'web' ? { 'X-Requested-With': CSRF } : {};
  }

  /**
   * Only inside `#exclusive`. `forLogout`: a token store that fails must not keep the session alive,
   * so the new access token is handed to logout anyway.
   */
  async #refresh(forLogout = false): Promise<string> {
    const repeatWithinMs = REPEAT_REFRESH_WITHIN_MS[this.#mode.platform];
    const epoch = this.#epoch;
    const before = this.#access?.token;
    let retried = false;
    let waits = 0;
    const retryOnce = async (): Promise<boolean> => {
      if (retried) return false;
      retried = true;
      await sleep(this.#clock, LOST_REFRESH_DELAY_MS);
      return true;
    };
    for (;;) {
      if (this.#epoch !== epoch) throw new SignedOutError();
      // Another tab's token arrived while we waited.
      if (this.#access !== undefined && this.#access.token !== before) return this.#access.token;

      let reply: Reply;
      const sentAt = this.#clock.now();
      const soon = () => this.#clock.now() - sentAt <= repeatWithinMs;
      try {
        reply = await this.#requestRefresh();
      } catch (error) {
        if (error instanceof NetworkError && soon() && (await retryOnce())) continue;
        throw error;
      }
      if (this.#epoch !== epoch) throw new SignedOutError();

      if (reply.status === 200) {
        const body = reply.body as RefreshResponse | MobileRefreshResponse;
        if (typeof body?.accessToken !== 'string') throw new NetworkError('bad_response');
        // Saved before anything uses the new session: the old refresh token is already retired.
        if (this.#mode.platform === 'mobile') {
          try {
            await this.#save((body as MobileRefreshResponse).refreshToken);
          } catch (error) {
            // Not adopted: only the logout may use a session whose token is not stored.
            if (forLogout) return body.accessToken;
            throw error;
          }
        }
        this.#adopt(body.accessToken, body.accessTokenExpiresAt);
        this.#post({
          type: 'token',
          accessToken: body.accessToken,
          accessTokenExpiresAt: body.accessTokenExpiresAt,
        });
        return body.accessToken;
      }
      const error = apiError(reply);
      // Only the server's own refusal signs out, not a bare 401 from something in between.
      if (reply.status === 401 && error.code !== undefined) {
        await this.#end('refused');
        throw new SignedOutError();
      }
      const wait = reply.retryAfterSeconds ?? 1;
      if (reply.status === 429 && waits < MAX_RATE_LIMIT_WAITS && wait <= MAX_RATE_LIMIT_SECONDS) {
        waits += 1;
        await sleep(this.#clock, wait * 1000);
        continue;
      }
      if (reply.status >= 500 && soon() && (await retryOnce())) continue;
      throw error;
    }
  }

  async #requestRefresh(): Promise<Reply> {
    if (this.#mode.platform === 'web') {
      return this.#send('post', '/auth/refresh', { headers: this.#csrfHeader() });
    }
    let refreshToken = this.#unsaved;
    try {
      refreshToken ??= await this.#mode.tokenStore.read();
    } catch {
      throw new StorageError();
    }
    // Nothing stored, or damaged beyond what the contract accepts: there is no session to renew.
    if (refreshToken === undefined || refreshToken.length < 43 || refreshToken.length > 512) {
      await this.#end('refused');
      throw new SignedOutError();
    }
    const body: MobileRefreshRequest = { refreshToken };
    return this.#send('post', '/auth/mobile/refresh', { body });
  }

  async #save(refreshToken: string): Promise<void> {
    if (this.#mode.platform !== 'mobile') return;
    try {
      await this.#mode.tokenStore.write(refreshToken);
      this.#unsaved = undefined;
    } catch {
      this.#unsaved = refreshToken;
      throw new StorageError();
    }
  }

  /** `takeover`: a sign-in over a live session, which no token comparison can show afterwards. */
  #adopt(token: string, expiresAt: string, takeover = false): void {
    const sessionId = sessionIdOf(token);
    const replaced =
      takeover ||
      (this.#sessionId !== undefined && sessionId !== undefined && sessionId !== this.#sessionId);
    this.#access = { token, expiresAt };
    this.#sessionId = sessionId ?? this.#sessionId;
    const wasSignedIn = this.#status === 'signed_in';
    this.#status = 'signed_in';
    if (replaced) {
      this.#epoch += 1;
      this.#emit({ type: 'replaced' });
    } else if (!wasSignedIn) {
      this.#emit({ type: 'signed_in' });
    }
  }

  #forget(): void {
    this.#epoch += 1;
    this.#access = undefined;
    this.#sessionId = undefined;
    this.#status = 'unknown';
    // Calls made from now on must not share the old session's refresh.
    this.#refreshing = undefined;
  }

  async #end(reason: SignedOutReason): Promise<void> {
    const wasSignedOut = this.#status === 'signed_out';
    this.#forget();
    this.#status = 'signed_out';
    this.#unsaved = undefined;
    if (reason !== 'other_tab') this.#post({ type: 'signed_out' });
    if (!wasSignedOut) this.#emit({ type: 'signed_out', reason });
    if (this.#mode.platform === 'mobile') {
      // The token is dead on the server, so a store that cannot delete it changes nothing.
      await this.#mode.tokenStore.clear().catch(() => undefined);
    }
  }

  #post(message: TabMessage): void {
    if (this.#mode.platform === 'web') this.#mode.channel?.post(message);
  }

  #onMessage(data: unknown): void {
    const message = data as Partial<TabMessage> | null;
    if (message?.type === 'token') {
      const { accessToken, accessTokenExpiresAt } = message;
      if (this.#status === 'signed_out' || typeof accessToken !== 'string') return;
      this.#adopt(accessToken, accessTokenExpiresAt ?? '');
    } else if (message?.type === 'signed_out') {
      void this.#end('other_tab');
    } else if (message?.type === 'signed_in') {
      this.#forget();
      this.#emit({ type: 'replaced' });
    }
  }

  #emit(event: SessionEvent): void {
    // A copy: a listener may subscribe or unsubscribe.
    for (const listener of [...this.#listeners]) {
      try {
        listener(event);
      } catch {
        // A broken screen must not leave the session half changed.
      }
    }
  }

  #exclusive<T>(work: () => Promise<T>): Promise<T> {
    const lock = this.#mode.platform === 'web' ? this.#mode.lock : undefined;
    const run = this.#queue.then(() => (lock ? lock(work) : work()));
    this.#queue = run.catch(() => undefined);
    return run;
  }
}

type TabMessage =
  | { type: 'token'; accessToken: string; accessTokenExpiresAt: string }
  | { type: 'signed_in' }
  | { type: 'signed_out' };
