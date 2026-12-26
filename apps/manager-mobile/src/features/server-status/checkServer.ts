import { ApiError, type AbortSignalLike, type ApiClient } from '@club/api-client';

export type ServerState = 'working' | 'notReady' | 'unreachable';

/** Asks the public status endpoint. It never throws: every failure is one of the states. */
export async function checkServer(
  client: Pick<ApiClient, 'request'> | undefined,
  signal?: AbortSignalLike,
): Promise<ServerState> {
  if (!client) return 'unreachable';
  try {
    const reply = await client.request('get', '/status', signal ? { signal } : {});
    // Anything else with status 200 is not our server, for example a captive portal.
    return reply?.status === 'ok' ? 'working' : 'unreachable';
  } catch (error) {
    const notReady =
      error instanceof ApiError && error.status === 503 && error.code === 'not_ready';
    return notReady ? 'notReady' : 'unreachable';
  }
}

export const STATE_MESSAGE = {
  checking: 'serverStatus:checking',
  working: 'serverStatus:working',
  notReady: 'serverStatus:notReady',
  unreachable: 'errors:network',
} as const;
