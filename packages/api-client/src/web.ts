// Adapters for browser objects, typed by shape so this package needs no DOM.
import type { RefreshLock, SessionChannel } from './platform.js';

/** `webRefreshLock(navigator.locks)` */
export function webRefreshLock(locks: {
  request<T>(name: string, callback: () => Promise<T>): Promise<T>;
}): RefreshLock {
  return (work) => locks.request('club-refresh', work);
}

/** `broadcastSessionChannel(new BroadcastChannel('club-session'))` */
export function broadcastSessionChannel(channel: {
  postMessage(message: unknown): void;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- the browser's MessageEvent
  onmessage: ((event: any) => void) | null;
}): SessionChannel {
  return {
    post: (message) => channel.postMessage(message),
    listen: (listener) => {
      channel.onmessage = (event: { data: unknown }) => listener(event.data);
    },
  };
}
