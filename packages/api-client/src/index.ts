// The API client shared by Manager web and Manager Mobile. No DOM, React or React Native imports.

// Web and mobile get contract types from here (or from ui-shared), never from @club/contracts.
export type * from '@club/contracts';

export { createApiClient, type ApiClient, type ApiClientOptions } from './client.js';
export {
  ApiError,
  NetworkError,
  SignedOutError,
  SignOutUnconfirmedError,
  StorageError,
} from './errors.js';
export {
  type AbortSignalLike,
  type Clock,
  type FetchInit,
  type FetchLike,
  type FetchResponse,
  type RefreshLock,
  type RefreshTokenStore,
  type SessionChannel,
} from './platform.js';
export {
  type ApiMethod,
  type ApiPath,
  type MethodsOf,
  type Request,
  type RequestOptions,
  type ResponseOf,
} from './request.js';
export {
  createLiveMap,
  liveMapTopic,
  minutesUsed,
  type LiveMapOptions,
  type LiveMapSnapshot,
} from './live-map.js';
export {
  createRealtime,
  type RealtimeOptions,
  type RealtimeStatus,
  type SocketLike,
} from './realtime.js';
export type { AuthMode, Session, SessionEvent, SessionStatus } from './session.js';
export { broadcastSessionChannel, webRefreshLock } from './web.js';

// Still imported by the apps/manager-web placeholder; remove both together.
export const PACKAGE_NAME = '@club/api-client';
