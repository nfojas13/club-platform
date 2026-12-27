// Web idle sign-out (ADR 0021). The server ends the session; this only reports that a person is
// there, shows the time the server says is left, and clears the screen when that time is over.
import type { ApiClient, IdleSignOut } from '@club/api-client';
import { WEB_IDLE_SIGN_OUT } from '@club/ui-shared';

/** A failed signal is tried again on later input, at most this often. */
export const RETRY_SIGNAL_MS = 5000;
/** How long an answer is waited for before the screen acts without it. */
export const ANSWER_WAIT_MS = 5000;
/** A session that ends this close to the end of the countdown ended for being idle. */
const DUE_MARGIN_MS = 5000;
const SIGNAL_EVERY_MS = WEB_IDLE_SIGN_OUT.signalIntervalSeconds * 1000;
const WARNING_MS = WEB_IDLE_SIGN_OUT.warningSeconds * 1000;
const TICK_MS = 1000;
/** Another tab's value this much below ours is checked with the server, not believed. */
const SHARED_SLACK_MS = 5000;

interface Stamp {
  readonly steady: number;
  readonly wall: number;
}
const stamp = (): Stamp => ({ steady: performance.now(), wall: Date.now() });
/**
 * The monotonic clock may stand still while the computer sleeps, so the wall clock counts too. A
 * wall clock that jumps only makes the server be asked sooner.
 */
const since = (start: Stamp) => Math.max(performance.now() - start.steady, Date.now() - start.wall);

/** What one tab tells the others, so that all count down from the newest answer. */
export interface Shared {
  readonly sessionId: string;
  readonly applies: boolean;
  readonly remainingMs: number;
}

export interface IdleOptions {
  client: ApiClient;
  sessionId: string;
  /** Whole seconds left while the warning is to be shown, otherwise undefined. */
  onWarning: (seconds: number | undefined) => void;
  /** The time is over and the server did not say otherwise. */
  onExpired: () => void;
}

export function createIdleController({ client, sessionId, onWarning, onExpired }: IdleOptions) {
  let deadline: { from: Stamp; ms: number } | undefined;
  /** Requests are numbered, so that a late answer never replaces a newer one. */
  let sent = 0;
  let applied = 0;
  /** Requests up to this number were sent before the newest value another tab told us. */
  let heard = 0;
  let rechecking = false;
  let signalling = false;
  let lastSignal: Stamp | undefined;
  let lastFailure: Stamp | undefined;
  /** The server was asked (or told us) inside the warning time, so the warning may show. */
  let confirmed = false;
  let asking = false;
  let expiring = false;
  let stopped = false;
  let timer: ReturnType<typeof setInterval> | undefined;
  const channel =
    typeof BroadcastChannel === 'undefined' ? undefined : new BroadcastChannel('club-idle');

  const left = () => (deadline ? deadline.ms - since(deadline.from) : undefined);

  function set(applies: boolean, ms: number, from: Stamp) {
    deadline = applies ? { from, ms } : undefined;
    confirmed = applies && ms <= WARNING_MS;
  }

  /** Whether `ms` is so much less than what we count down that one of the two is out of date. */
  const muchLess = (ms: number) => {
    const mine = left();
    return mine !== undefined && ms < mine - SHARED_SLACK_MS;
  };

  function apply(method: 'get' | 'post', answer: IdleSignOut, order: number, from: Stamp) {
    if (stopped) return;
    // An older server has no such route and a fake may answer anything: then nothing applies.
    const applies = answer?.applies === true && typeof answer.remainingSeconds === 'number';
    const ms = applies ? answer.remainingSeconds! * 1000 : 0;
    // A signal's answer is always news: it moved the server's time. A reading can be out of date,
    // when a later request has answered or another tab has told us more since it was sent.
    if (method === 'get' && (order < applied || (order <= heard && applies && muchLess(ms))))
      return;
    applied = Math.max(applied, order);
    channel?.postMessage({ sessionId, applies, remainingMs: ms } satisfies Shared);
    set(applies, ms, from);
    tick();
  }

  async function ask(method: 'get' | 'post'): Promise<void> {
    const order = (sent += 1);
    const from = stamp();
    apply(method, await client.request(method, '/auth/activity'), order, from);
  }

  /** Resolves true when an answer came in time. */
  const readInTime = () =>
    new Promise<boolean>((resolve) => {
      const giveUp = setTimeout(() => resolve(false), ANSWER_WAIT_MS);
      ask('get')
        .then(
          () => resolve(true),
          () => resolve(false),
        )
        .finally(() => clearTimeout(giveUp));
    });

  async function expire() {
    expiring = true;
    const answered = await readInTime();
    expiring = false;
    const ms = left();
    // An answer with no time left is asked about again at the next tick.
    if (!stopped && !answered && ms !== undefined && ms <= 0) onExpired();
  }

  function tick() {
    if (stopped) return;
    const ms = left();
    if (ms === undefined || ms > WARNING_MS) {
      confirmed = false;
      onWarning(undefined);
      return;
    }
    if (ms <= 0) {
      if (!expiring) void expire();
      return;
    }
    if (confirmed) {
      onWarning(Math.ceil(ms / 1000));
    } else if (!asking) {
      // Another tab may have been used: ask before warning.
      asking = true;
      void readInTime().then(() => {
        asking = false;
        confirmed = true;
        tick();
      });
    }
  }

  /** `now`: the warning is up, so the minute between signals is not waited out. */
  async function signal(now = false) {
    if (stopped || signalling) return;
    const warned = now || (confirmed && deadline !== undefined);
    if (!warned && lastSignal && since(lastSignal) < SIGNAL_EVERY_MS) return;
    if (lastFailure && since(lastFailure) < RETRY_SIGNAL_MS) return;
    signalling = true;
    const from = stamp();
    try {
      await ask('post');
      lastSignal = from;
      lastFailure = undefined;
    } catch {
      // A refused session ends itself in api-client; anything else is tried on later input.
      lastFailure = from;
    } finally {
      signalling = false;
    }
  }

  return {
    start() {
      stopped = false;
      if (channel) {
        channel.onmessage = ({ data }: MessageEvent<Shared>) => {
          if (data?.sessionId !== sessionId) return;
          if (data.applies && muchLess(data.remainingMs)) {
            // An older reading of that tab, or a lowered limit: the server says which.
            if (!rechecking) {
              rechecking = true;
              void ask('get')
                .catch(() => undefined)
                .finally(() => (rechecking = false));
            }
            return;
          }
          heard = sent;
          // Acted on at the next tick. Acting here could have two tabs ask the server in turn
          // without any pause, each answer setting off the other.
          set(data.applies, data.remainingMs, stamp());
        };
      }
      timer = setInterval(tick, TICK_MS);
    },
    stop() {
      stopped = true;
      clearInterval(timer);
      channel?.close();
    },
    /** A failed read changes nothing: the countdown goes on. */
    read: () => ask('get').catch(() => undefined),
    signal,
    /** Whether a session that ends now ended for being idle. */
    due: () => {
      const ms = left();
      return ms !== undefined && ms <= DUE_MARGIN_MS;
    },
  };
}
