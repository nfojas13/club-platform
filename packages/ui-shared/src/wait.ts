/** A wait the server asked for (`Retry-After`, in seconds), split for display. */
export function waitTime(retryAfterSeconds: number): { minutes: number; seconds: number } {
  const total = Math.max(0, Math.ceil(retryAfterSeconds));
  return { minutes: Math.floor(total / 60), seconds: total % 60 };
}
