import { DEFAULT_LANGUAGE, resources, type Language } from './i18n/index.js';

export const DEFAULT_TIME_ZONE = 'Asia/Manila';

export interface DateFormatOptions {
  /** Default `en`. */
  readonly language?: Language;
  /** The organization's time zone from the server. Default `Asia/Manila`. */
  readonly timeZone?: string;
}

// The contract's UtcTimestamp. Parsed here because engines differ on more than 3 decimals.
const UTC_TIMESTAMP = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d{1,6})?Z$/;

function toInstant(value: string | Date): Date {
  if (typeof value !== 'string') {
    if (Number.isNaN(value.getTime())) throw new RangeError('invalid Date');
    return value;
  }
  const match = UTC_TIMESTAMP.exec(value);
  if (match) {
    const [year, month, day, hour, minute, second] = match.slice(1).map(Number) as [
      number,
      number,
      number,
      number,
      number,
      number,
    ];
    const instant = new Date(0);
    instant.setUTCFullYear(year, month - 1, day);
    instant.setUTCHours(hour, minute, second);
    // Refuses 30 February and hour 24, which the setters would roll over.
    if (instant.toISOString().slice(0, 19) === value.slice(0, 19)) return instant;
  }
  throw new RangeError('expected a UTC timestamp ending in Z');
}

// Creating a formatter is slow, and lists format many instants.
const formatters = new Map<string, Intl.DateTimeFormat>();

/**
 * Intl is used only as the time zone database: `format()` with numeric `en-US` fields, which is
 * the least that browsers and Hermes (Android and iOS) both support. Month names and order come
 * from our own strings, because devices do not all carry Filipino locale data.
 */
function formatterFor(timeZone: string): Intl.DateTimeFormat {
  // Intl reads `undefined` or '' as the zone of the device or fails differently per engine.
  if (!timeZone) throw new RangeError('a time zone is required');
  let formatter = formatters.get(timeZone);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat('en-US', {
      timeZone,
      year: 'numeric',
      month: 'numeric',
      day: 'numeric',
      hour: 'numeric',
      minute: '2-digit',
      hour12: false,
    });
    formatters.set(timeZone, formatter);
  }
  return formatter;
}

function localFields(value: string | Date, options: DateFormatOptions) {
  const text = formatterFor(options.timeZone ?? DEFAULT_TIME_ZONE).format(toInstant(value));
  // en-US order: month, day, year, hour, minute.
  const numbers = text.match(/\d+/g)?.map(Number) ?? [];
  if (numbers.length !== 5) throw new RangeError('unexpected date format from Intl');
  const [month, day, year, hour, minute] = numbers as [number, number, number, number, number];
  // An engine that ignores hour12:false writes AM or PM; without this, afternoons would show as
  // mornings. Some engines also write midnight as 24.
  const period = /\b([ap])\.?m\b/i.exec(text)?.[1]?.toLowerCase();
  const hour24 = period ? (hour % 12) + (period === 'p' ? 12 : 0) : hour % 24;
  return { month, day, year, hour: hour24, minute };
}

const fill = (template: string, values: Record<string, string | number>) =>
  template.replace(/\{\{(\w+)\}\}/g, (_, name: string) => String(values[name]));

/** For example `Dec 23, 2026`. Takes a UTC timestamp from the server, or a Date. */
export function formatDate(value: string | Date, options: DateFormatOptions = {}): string {
  const { format } = resources[options.language ?? DEFAULT_LANGUAGE];
  const { month, day, year } = localFields(value, options);
  const name = Object.values(format.month)[month - 1] ?? '';
  return fill(format.date, { month: name, day, year });
}

/** For example `2:05 PM`. */
export function formatTime(value: string | Date, options: DateFormatOptions = {}): string {
  const { format } = resources[options.language ?? DEFAULT_LANGUAGE];
  const { hour, minute } = localFields(value, options);
  return fill(format.time, {
    hour: hour % 12 || 12,
    minute: String(minute).padStart(2, '0'),
    period: hour < 12 ? format.am : format.pm,
  });
}

/** A length of time in whole minutes, for example `1 h 5 min`. */
export function formatDuration(
  totalMinutes: number,
  options: Pick<DateFormatOptions, 'language'> = {},
): string {
  const { format } = resources[options.language ?? DEFAULT_LANGUAGE];
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  return fill(hours === 0 ? format.minutes : format.hoursMinutes, { hours, minutes });
}

/** For example `Dec 23, 2026, 2:05 PM`. */
export function formatDateTime(value: string | Date, options: DateFormatOptions = {}): string {
  const { format } = resources[options.language ?? DEFAULT_LANGUAGE];
  return fill(format.dateTime, {
    date: formatDate(value, options),
    time: formatTime(value, options),
  });
}
