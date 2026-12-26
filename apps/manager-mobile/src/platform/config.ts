const DEVELOPMENT_URL = 'http://localhost:3000/api/v1';

/** The server's API address. Undefined when a release build was made without one. */
export function apiBaseUrl(value: string | undefined, development: boolean): string | undefined {
  return value?.trim() || (development ? DEVELOPMENT_URL : undefined);
}
