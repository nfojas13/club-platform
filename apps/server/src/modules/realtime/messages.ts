import { SOCKET_LIMITS, type KnownEvent } from '@club/contracts';
import { z } from 'zod';
import { newUuidV7 } from '../../outbox/index.js';

/** Messages of the manager socket: the contract's shapes, checked strictly in both directions. */

const UUID_PATTERN = '[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}';
/** The contract's EntityId: a lower-case UUID. */
export const entityId = z.string().regex(new RegExp(`^${UUID_PATTERN}$`));
const BRANCH_TOPIC = new RegExp(`^branch:(${UUID_PATTERN})(:map)?$`);

export const clientMessage = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('authenticate'), accessToken: z.string().min(1).max(4096) }),
  z.strictObject({
    type: z.literal('subscribe'),
    requestId: entityId,
    topics: z.array(z.string().min(1).max(100)).max(SOCKET_LIMITS.maxTopics),
  }),
  z.strictObject({ type: z.literal('heartbeat') }),
]);
export type ClientMessage = z.infer<typeof clientMessage>;

/** The branch of a `branch:{branchId}` or `branch:{branchId}:map` topic; else undefined. */
export const branchOfTopic = (topic: string): string | undefined => BRANCH_TOPIC.exec(topic)?.[1];
export const isMapTopic = (topic: string): boolean => BRANCH_TOPIC.exec(topic)?.[2] !== undefined;
export const branchTopic = (branchId: string): string => `branch:${branchId}`;
export const mapTopic = (branchId: string): string => `branch:${branchId}:map`;

/** What travels through `pg_notify`: the message the sockets get. */
export const branchUpdatedMessage = z
  .strictObject({
    id: z.uuid(),
    type: z.literal('branch.updated'),
    v: z.literal(1),
    branchId: entityId,
    occurredAt: z.iso.datetime(),
    data: z.strictObject({ branchId: entityId, version: z.number().int().min(1) }),
  })
  .refine((m) => m.branchId === m.data.branchId);

/** A new event in the contract's envelope. */
export function serverEvent<T extends KnownEvent['type']>(
  type: T,
  data: Extract<KnownEvent, { type: T }>['data'],
  branchId?: string,
  occurredAt: string = new Date().toISOString(),
): string {
  return JSON.stringify({
    id: newUuidV7(),
    type,
    v: 1,
    ...(branchId === undefined ? {} : { branchId }),
    occurredAt,
    data,
  });
}
