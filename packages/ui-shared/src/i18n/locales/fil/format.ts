import type { format as english } from '../en/format.js';

export const format: typeof english = {
  date: '{{month}} {{day}}, {{year}}',
  time: '{{hour}}:{{minute}} {{period}}',
  dateTime: '{{date}}, {{time}}',
  am: 'AM',
  pm: 'PM',
  minutes: '{{minutes}} min',
  hoursMinutes: '{{hours}} oras {{minutes}} min',
  month: {
    jan: 'Ene',
    feb: 'Peb',
    mar: 'Mar',
    apr: 'Abr',
    may: 'May',
    jun: 'Hun',
    jul: 'Hul',
    aug: 'Ago',
    sep: 'Set',
    oct: 'Okt',
    nov: 'Nob',
    dec: 'Dis',
  },
};
