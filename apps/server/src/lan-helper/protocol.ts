/**
 * The local socket between the API and the LAN helper (ADR 0025): its path and its messages, one
 * line of JSON each way. The helper and the API both use this module, so it loads nothing heavy.
 */
import { z } from 'zod';

/** The longest message, with its `\n`. */
export const MAX_LINE_BYTES = 200;

/** `sun_path` of a unix socket, without its ending zero. */
const MAX_PATH_BYTES = 107;
const PIPE_PREFIX = '\\\\.\\pipe\\';

export const SOCKET_PATH_MESSAGE =
  'must be an absolute path of at most 107 bytes (on Windows a pipe name, \\\\.\\pipe\\...)';

export const isPipeName = (path: string): boolean => path.startsWith(PIPE_PREFIX);

/** An absolute path, on Windows a pipe name. A leading zero byte (an abstract socket) is neither. */
export function isSocketPath(path: string, platform: NodeJS.Platform = process.platform): boolean {
  if (Buffer.byteLength(path) > MAX_PATH_BYTES || path.includes('\0')) return false;
  return platform === 'win32'
    ? isPipeName(path) && path.length > PIPE_PREFIX.length
    : path.startsWith('/') && path.length > 1;
}

/** Lower case, not zero and not a group address (the lowest bit of the first byte). */
const mac = z
  .string()
  .regex(/^[0-9a-f][02468ace](:[0-9a-f]{2}){5}$/)
  .refine((value) => value !== '00:00:00:00:00:00');

const request = z.discriminatedUnion('op', [
  z.strictObject({ v: z.literal(1), op: z.literal('check') }),
  z.strictObject({ v: z.literal(1), op: z.literal('wake'), mac }),
]);

const reply = z.union([
  z.strictObject({ v: z.literal(1), ok: z.literal(true) }),
  z.strictObject({
    v: z.literal(1),
    ok: z.literal(false),
    error: z.enum(['bad_request', 'no_network', 'send_failed']),
  }),
]);

export type HelperRequest = z.output<typeof request>;
export type HelperReply = z.output<typeof reply>;
export type HelperError = Extract<HelperReply, { ok: false }>['error'];

export const encodeLine = (message: HelperRequest | HelperReply): string =>
  `${JSON.stringify(message)}\n`;

function parse<T>(schema: z.ZodType<T>, line: string): T | undefined {
  try {
    return schema.safeParse(JSON.parse(line)).data;
  } catch {
    return undefined;
  }
}

/** A line without its `\n`. Undefined: not a request or reply of this protocol. */
export const parseRequest = (line: string): HelperRequest | undefined => parse(request, line);
export const parseReply = (line: string): HelperReply | undefined => parse(reply, line);

/**
 * Collects the bytes of one line. Returns the line once it is complete, null while it is not, and
 * undefined when it cannot fit in `MAX_LINE_BYTES` any more. What follows the line is ignored.
 */
export function lineReader(): (chunk: Buffer | string) => string | null | undefined {
  let buffered = Buffer.alloc(0);
  return (data) => {
    // A socket gives a string only when an encoding was set, which nobody here does.
    const chunk = typeof data === 'string' ? Buffer.from(data) : data;
    buffered = Buffer.concat([buffered, chunk.subarray(0, MAX_LINE_BYTES - buffered.length)]);
    const end = buffered.indexOf('\n');
    if (end !== -1) return buffered.toString('utf8', 0, end);
    return buffered.length >= MAX_LINE_BYTES ? undefined : null;
  };
}
