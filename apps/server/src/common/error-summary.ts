const NAME = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;
const CODE = /^[A-Za-z0-9_.-]{1,40}$/;

/**
 * The only text of a failure that is stored in `outbox_deliveries.last_error`: the class name and,
 * when there is one, the short code (an SQLSTATE such as `23505`, `ECONNRESET`). Never the message,
 * which can hold SQL, values or connection details, and never a stack. The log has the same text.
 */
export function summarizeError(err: unknown): string {
  if (typeof err !== 'object' || err === null) return 'NonErrorThrown';
  const name = (err as { name?: unknown }).name;
  const code = (err as { code?: unknown }).code;
  const safeName = typeof name === 'string' && NAME.test(name) ? name : 'Error';
  return typeof code === 'string' && CODE.test(code) ? `${safeName}:${code}` : safeName;
}
