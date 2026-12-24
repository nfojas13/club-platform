import {
  broadcastSessionChannel,
  createApiClient,
  webRefreshLock,
  type ApiClient,
  type ApiClientOptions,
} from '@club/api-client';

/**
 * The API client of the web app. The access token lives in its memory only and the refresh token in
 * an HttpOnly cookie, so no script here ever stores a token.
 */
export function createWebClient(overrides: Partial<ApiClientOptions> = {}): ApiClient {
  return createApiClient({
    baseUrl: '/api/v1',
    auth: {
      platform: 'web',
      // Web Locks exist in every browser this app supports, on https and localhost. Without them
      // tabs could refresh at the same time and end the session, never leak it.
      lock: navigator.locks ? webRefreshLock(navigator.locks) : (work) => work(),
      ...(typeof BroadcastChannel === 'undefined'
        ? {}
        : { channel: broadcastSessionChannel(new BroadcastChannel('club-session')) }),
    },
    ...overrides,
  });
}
