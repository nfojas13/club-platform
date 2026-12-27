import { DomainError } from './errors.js';

const WEEKDAYS = { Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6, Sun: 7 } as const;

/** 1 = Monday to 7 = Sunday, the same as `isodow` in PostgreSQL. */
export type IsoWeekday = (typeof WEEKDAYS)[keyof typeof WEEKDAYS];

export interface LocalTime {
  readonly weekday: IsoWeekday;
  /** The clock reading as hours x 3600 + minutes x 60 + seconds. Not the time since midnight on a DST day. */
  readonly secondOfDay: number;
}

// Creating a formatter is slow and the remaining-time forecast converts up to 10,080 instants.
// Only valid zone names are stored, so the size is bounded.
const formatters = new Map<string, Intl.DateTimeFormat>();

// Abbreviations are ambiguous: Intl reads PST as Los Angeles, not as Philippine Standard Time.
const ZONE_NAME = /^(?:UTC|(?!SystemV\/)[A-Z_]+\/[A-Z0-9_+\-/]+)$/i;

function createFormatter(timeZone: string): Intl.DateTimeFormat {
  // Intl would read `undefined` as the zone of the machine. The pattern must run before any cache
  // lookup, because toLowerCase turns some other characters into ASCII letters.
  if (typeof timeZone !== 'string' || !ZONE_NAME.test(timeZone)) throw invalidTimeZone();
  try {
    return new Intl.DateTimeFormat('en-US', {
      timeZone,
      numberingSystem: 'latn',
      hourCycle: 'h23',
      weekday: 'short',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    });
  } catch {
    throw invalidTimeZone();
  }
}

/** The formatter of a zone that is used for conversions, kept for the next one. */
function formatterFor(timeZone: string): Intl.DateTimeFormat {
  const cached =
    typeof timeZone === 'string' && ZONE_NAME.test(timeZone)
      ? formatters.get(timeZone.toLowerCase())
      : undefined;
  if (cached) return cached;
  const formatter = createFormatter(timeZone);
  formatters.set(timeZone.toLowerCase(), formatter);
  return formatter;
}

const invalidTimeZone = () => new DomainError('invalid_time_zone', 'expected an IANA zone name');

/**
 * Accepts UTC and Area/Location names such as Asia/Manila, in any letter case. Refuses offsets such
 * as +08:00, and abbreviations and other names without an area, such as PST, EST and PRC.
 */
export function isIanaTimeZone(timeZone: string): boolean {
  try {
    // Not kept: checking a whole list of names would leave a formatter for each in memory.
    createFormatter(timeZone);
    return true;
  } catch {
    return false;
  }
}

/**
 * The local weekday and clock time at an instant. Every instant has exactly one: readings inside a
 * skipped hour never occur, and both passes through a repeated hour give the same readings.
 * Milliseconds are dropped.
 */
export function toLocalTime(instant: Date, timeZone: string): LocalTime {
  if (Number.isNaN(instant.getTime())) {
    throw new DomainError('invalid_instant', 'the Date is invalid');
  }
  const parts = Object.fromEntries(
    formatterFor(timeZone)
      .formatToParts(instant)
      .map(({ type, value }) => [type, value]),
  );
  return {
    weekday: WEEKDAYS[parts.weekday as keyof typeof WEEKDAYS],
    secondOfDay: Number(parts.hour) * 3600 + Number(parts.minute) * 60 + Number(parts.second),
  };
}
