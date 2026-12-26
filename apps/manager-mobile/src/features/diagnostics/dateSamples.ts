import { formatDateTime, type Language } from '@club/ui-shared';

const INSTANT = '2026-12-31T16:05:00Z';
/** The last one does not exist, to see what a device does with a zone it does not know. */
const ZONES = ['Asia/Manila', 'UTC', 'America/St_Johns', 'Mars/Olympus_Mons'];

export function dateSamples(language: Language) {
  return ZONES.map((timeZone) => {
    try {
      return { timeZone, text: formatDateTime(INSTANT, { language, timeZone }) };
    } catch (error) {
      return { timeZone, text: error instanceof Error ? error.name : 'Error' };
    }
  });
}
