// The one live connection of the signed-in operator. AuthStore starts and stops it; screens say
// which topics they want and listen. Nothing here is activity for idle sign-out (ADR 0021).
import {
  createRealtime,
  type KnownEvent,
  type RealtimeOptions,
  type RealtimeStatus,
  type Session,
} from '@club/api-client';

export type LiveOptions = Pick<RealtimeOptions, 'url' | 'createSocket' | 'allowInsecure'>;

export interface LiveListener {
  status?: (status: RealtimeStatus) => void;
  event?: (event: KnownEvent) => void;
  /** With the topics the same answer refused. */
  resync?: (refused: readonly string[]) => void;
  refused?: (topics: readonly string[]) => void;
}

export function createLiveConnection(session: Session, options: LiveOptions) {
  const listeners = new Set<LiveListener>();
  const each = (work: (listener: LiveListener) => void) => {
    for (const listener of [...listeners]) work(listener);
  };
  const realtime = createRealtime({
    ...options,
    session,
    onStatus: (status) => each((l) => l.status?.(status)),
    onEvent: (event) => each((l) => l.event?.(event)),
    onResync: (refused) => each((l) => l.resync?.(refused.map(({ topic }) => topic))),
    onRefused: (refused) => each((l) => l.refused?.(refused.map(({ topic }) => topic))),
  });
  return {
    start: () => realtime.start(),
    stop: () => realtime.stop(),
    reconnectNow: () => realtime.reconnectNow(),
    setTopics: (topics: readonly string[]) => realtime.setTopics(topics),
    status: () => realtime.status,
    listen(listener: LiveListener): () => void {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
  };
}

export type LiveConnection = ReturnType<typeof createLiveConnection>;

/** The manager socket of the server this page came from. */
export function browserLiveOptions(): LiveOptions {
  const insecure = window.location.protocol === 'http:';
  return {
    url: `${insecure ? 'ws' : 'wss'}://${window.location.host}/ws/v1/manager`,
    // No worse than the page itself, which also carries the session.
    allowInsecure: insecure,
  };
}
