import type { Logger } from 'pino';
import { redactString } from '../../common/logging/redact.js';
import { AddressBuckets, TokenBucket } from '../realtime/index.js';
import type { LogEntry } from './host-messages.js';

/** Entries of one PC: a burst, then a steady rate. Kept over reconnects. */
export const PC_LOG_BURST = 30;
export const PC_LOG_PER_SECOND = 0.2;
/** Entries of all PCs together, so that a whole club cannot fill the disk either. */
export const ALL_LOG_BURST = 500;
export const ALL_LOG_PER_SECOND = 20;

const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
/** Long unbroken runs are keys and tokens far more often than words. Ids stay. */
const LONG_RUN = /[A-Za-z0-9_+=-]{32,}/g;

/** A PC's text as it may be logged: no control characters, no credentials. */
export function cleanPcText(text: string): string {
  return redactString(text.replace(/[\p{Cc}\p{Cf}\u2028\u2029]+/gu, ' ')).replace(
    LONG_RUN,
    (run) => (UUID.test(run) ? run : '[redacted]'),
  );
}

/** Writes the warnings of PCs to the server log, with a limit per PC and over all. */
export class PcLog {
  readonly #perPc = new AddressBuckets(PC_LOG_BURST, PC_LOG_PER_SECOND);
  readonly #all = new TokenBucket(ALL_LOG_BURST, ALL_LOG_PER_SECOND);
  readonly #dropped = new Map<string, number>();

  constructor(private readonly logger: Logger) {}

  write(pc: { deviceId: string; branchId: string }, entries: readonly LogEntry[]): void {
    for (const entry of entries) {
      if (!this.#perPc.take(pc.deviceId) || !this.#all.take()) {
        this.#dropped.set(pc.deviceId, (this.#dropped.get(pc.deviceId) ?? 0) + 1);
        continue;
      }
      const dropped = this.#dropped.get(pc.deviceId);
      this.#dropped.delete(pc.deviceId);
      // Always a warning of the server: a PC does not decide what raises an alarm here.
      this.logger.warn(
        {
          event: 'pc_log',
          deviceId: pc.deviceId,
          branchId: pc.branchId,
          pcLevel: entry.level,
          text: cleanPcText(entry.message),
          ...(entry.secondsAgo === undefined ? {} : { secondsAgo: entry.secondsAgo }),
          ...(dropped === undefined ? {} : { droppedBefore: dropped }),
        },
        'message from a PC',
      );
    }
  }
}
