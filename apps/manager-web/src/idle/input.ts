/**
 * Only input that the browser itself produced counts (ADR 0021): a script's `dispatchEvent` does
 * not. Separate so that tests, whose events are never trusted, can replace it.
 */
export const isRealInput = (event: Event) => event.isTrusted;
