// Joins the shared live map state to the live connection for one branch.
import { ApiError, createLiveMap, liveMapTopic } from '@club/api-client';
import { useEffect, useState, useSyncExternalStore } from 'react';
import { useSession } from '../shared/data';

/** api-client asks again for a refused topic only after this long. */
const ASK_AGAIN_MS = 11_000;

export function useLiveMap(branchId: string) {
  const { auth } = useSession();
  const [map] = useState(() =>
    createLiveMap({
      branchId,
      load: async () => {
        try {
          return await auth.client.request('get', '/branches/{branchId}/live-map', {
            path: { branchId },
          });
        } catch (error) {
          // The operator may do less than the screen assumes: ask who they are now.
          if (error instanceof ApiError && error.status === 403) void auth.check();
          throw error;
        }
      },
      monotonic: () => performance.now(),
    }),
  );

  useEffect(() => {
    const { live } = auth;
    const topic = liveMapTopic(branchId);
    let again: ReturnType<typeof setTimeout> | undefined;
    const unlisten = live?.listen({
      status: map.connection,
      event: map.event,
      resync: (refused) => {
        if (!refused.includes(topic)) map.resync();
      },
      refused: (topics) => {
        if (!topics.includes(topic)) return;
        map.refuse();
        // The operator may have lost the permission: the profile says.
        void auth.check();
        clearTimeout(again);
        again = setTimeout(() => live.setTopics([topic]), ASK_AGAIN_MS);
      },
    });
    if (live) map.connection(live.status());
    // Subscribe first, then load: no change falls between the two.
    live?.setTopics([topic]);
    map.start();
    return () => {
      clearTimeout(again);
      unlisten?.();
      live?.setTopics([]);
      map.stop();
    };
  }, [auth, branchId, map]);

  return { map, ...useSyncExternalStore(map.subscribe, map.getSnapshot) };
}
