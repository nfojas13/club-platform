import { createApiClient, type ApiClient, type ApiClientOptions } from '@club/api-client';

/**
 * Undefined when there is no usable address, so that the app can say the server cannot be reached
 * instead of crashing at start. Only a development build may pass `development`, which allows http.
 */
export function createClient(
  baseUrl: string | undefined,
  development: boolean,
  options: Omit<ApiClientOptions, 'baseUrl' | 'allowInsecure'>,
): ApiClient | undefined {
  if (baseUrl === undefined) return undefined;
  try {
    return createApiClient({ ...options, baseUrl, allowInsecure: development });
  } catch {
    return undefined;
  }
}
