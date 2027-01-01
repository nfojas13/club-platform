export const format = {
  date: '{{month}} {{day}}, {{year}}',
  time: '{{hour}}:{{minute}} {{period}}',
  dateTime: '{{date}}, {{time}}',
  am: 'AM',
  pm: 'PM',
  minutes: '{{minutes}} min',
  hoursMinutes: '{{hours}} h {{minutes}} min',
  // In calendar order: formatDate takes them by position.
  month: {
    jan: 'Jan',
    feb: 'Feb',
    mar: 'Mar',
    apr: 'Apr',
    may: 'May',
    jun: 'Jun',
    jul: 'Jul',
    aug: 'Aug',
    sep: 'Sep',
    oct: 'Oct',
    nov: 'Nov',
    dec: 'Dec',
  },
};
