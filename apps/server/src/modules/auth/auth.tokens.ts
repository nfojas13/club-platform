export const AUTH_CONFIG = Symbol('AUTH_CONFIG');
/** The server's clock. Tests fix it. */
export const AUTH_CLOCK = Symbol('AUTH_CLOCK');
export type AuthClock = () => Date;
/** Waits for a number of milliseconds. Tests replace it so that the throttle delay costs no time. */
export const AUTH_SLEEP = Symbol('AUTH_SLEEP');
export type AuthSleep = (ms: number) => Promise<void>;
