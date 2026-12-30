import { z } from 'zod';

/*
 * What a PC may send on its socket: the contract's closed shapes (events.schema.json). Nothing
 * here names a PC, a branch or a time: the PC is the one of the token, and the clock the server's.
 */

const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const id = z.string().regex(UUID);
const clientVersion = z.string().regex(/^\d{1,5}\.\d{1,5}\.\d{1,5}(\.\d{1,5})?$/);
const computerName = z.string().regex(/^[A-Za-z0-9._-]{1,63}$/);

export const logEntry = z.strictObject({
  level: z.enum(['warning', 'error']),
  message: z
    .string()
    .min(1)
    // Code points, as the contract counts.
    .refine((v) => [...v].length <= 500),
  secondsAgo: z.number().int().min(0).max(86_400).optional(),
});

export const hostMessage = z.discriminatedUnion('type', [
  z.strictObject({
    type: z.literal('authenticate'),
    accessToken: z.string().min(1).max(4096),
    bootId: id,
    clientVersion,
  }),
  z.strictObject({
    type: z.literal('heartbeat'),
    bootId: id,
    clientVersion,
    computerName: computerName.optional(),
  }),
  z.strictObject({
    type: z.literal('command_result'),
    commandId: id,
    outcome: z.enum(['done', 'expired', 'duplicate', 'failed']),
  }),
  z.strictObject({ type: z.literal('log'), entries: z.array(logEntry).min(1).max(10) }),
  z.strictObject({ type: z.literal('recovery_used'), sessionId: id.optional() }),
]);
export type HostMessage = z.infer<typeof hostMessage>;
export type LogEntry = z.infer<typeof logEntry>;
