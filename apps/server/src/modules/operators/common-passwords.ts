/**
 * TEMPORARY. ADR 0017 requires refusing the 10,000 most common passwords. Only those of ten or more
 * characters matter (the minimum length refuses the rest). This short list stands in until the full
 * list is added together with P1-14, which needs the same check for change-password.
 */
const COMMON = new Set([
  '1234567890',
  '12345678910',
  '0123456789',
  '1q2w3e4r5t',
  '1qaz2wsx3edc',
  'qwertyuiop',
  'qwertyuiop1',
  'qwerty1234',
  'qwerty12345',
  'qwerty123456',
  'asdfghjkl1',
  'password12',
  'password123',
  'password1234',
  'password12345',
  'passw0rd123',
  'iloveyou12',
  'iloveyou123',
  'abcdefghij',
  'abc1234567',
  'administrator',
  'welcome123',
  'welcome1234',
  'changeme123',
  'letmein123',
  'superman123',
  'internet123',
  'computer123',
  'gamingclub',
  'gamingclub1',
  'gamingclub123',
]);

export const isCommonPassword = (normalizedLowerCase: string): boolean =>
  COMMON.has(normalizedLowerCase);
