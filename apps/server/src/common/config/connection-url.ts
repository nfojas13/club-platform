import type { Secret } from '../secret.js';

export interface PostgresTarget {
  readonly host: string;
  readonly port: number;
  readonly database: string;
  readonly user: string;
  readonly password: string;
  /** `sslmode=verify-full`: TLS with the certificate and the host name checked. */
  readonly verifyFull: boolean;
  readonly applicationName?: string;
}

/** Role and database names we accept: lower case words, so quoting never matters. */
export const IDENTIFIER = /^[a-z_][a-z0-9_]{0,62}$/;

/** What is wrong with a URL, as a fixed text that holds no part of it. */
export class UrlProblem extends Error {}

/** The only query parameters accepted. Others (`options`, `statement_timeout`) could override our settings. */
const ALLOWED_PARAMS = ['sslmode', 'application_name'];

function decode(part: string): string {
  try {
    return decodeURIComponent(part);
  } catch {
    throw new UrlProblem('contains an invalid percent-encoded character');
  }
}

/**
 * Splits a postgres:// URL into its parts and refuses what we do not support. Throws UrlProblem
 * with a fixed text; the config code adds the variable name.
 */
export function parsePostgresUrl(secret: Secret): PostgresTarget {
  let url: URL;
  try {
    url = new URL(secret.reveal());
  } catch {
    throw new UrlProblem('is not a valid URL');
  }
  for (const [name, value] of url.searchParams) {
    if (!ALLOWED_PARAMS.includes(name)) {
      throw new UrlProblem('may only have the query parameters sslmode and application_name');
    }
    if (name === 'sslmode' && value !== 'disable' && value !== 'verify-full') {
      throw new UrlProblem('must use sslmode=disable or sslmode=verify-full');
    }
  }
  const applicationName = url.searchParams.get('application_name');
  return {
    host: decode(url.hostname.replace(/^\[|\]$/g, '')),
    port: url.port === '' ? 5432 : Number(url.port),
    database: decode(url.pathname.replace(/^\//, '')),
    user: decode(url.username),
    password: decode(url.password),
    verifyFull: url.searchParams.get('sslmode') === 'verify-full',
    ...(applicationName === null ? {} : { applicationName }),
  };
}

const LOOPBACK = new Set(['127.0.0.1', '::1', 'localhost']);

/**
 * In production the connection must stay on this machine (loopback or a unix socket) or use TLS
 * with the server certificate checked. Returns the problem as a fixed text, or undefined.
 */
export function productionTransportProblem(target: PostgresTarget): string | undefined {
  if (target.verifyFull || LOOPBACK.has(target.host) || target.host.startsWith('/')) {
    return undefined;
  }
  return 'in production must point to this machine (127.0.0.1, ::1 or a unix socket) or use sslmode=verify-full';
}

/** Settings for `pg`, built field by field: nothing in the URL can add a setting of its own. */
export function pgConnection(target: PostgresTarget) {
  return {
    host: target.host,
    port: target.port,
    database: target.database,
    user: target.user,
    password: target.password,
    ...(target.verifyFull ? { ssl: { rejectUnauthorized: true } } : {}),
    ...(target.applicationName === undefined ? {} : { application_name: target.applicationName }),
  };
}

/** Checks one URL of the environment. Problems are fixed texts that start with the variable name. */
export function checkUrl(
  variable: string,
  secret: Secret,
  production: boolean,
): { readonly target?: PostgresTarget; readonly problems: string[] } {
  try {
    const target = parsePostgresUrl(secret);
    const transport = production ? productionTransportProblem(target) : undefined;
    return transport === undefined
      ? { target, problems: [] }
      : { problems: [`${variable}: ${transport}`] };
  } catch (err) {
    if (err instanceof UrlProblem) return { problems: [`${variable}: ${err.message}`] };
    throw err;
  }
}
