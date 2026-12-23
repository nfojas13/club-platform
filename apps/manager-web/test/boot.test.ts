// @vitest-environment node
/// <reference types="node" />
import { resolveLanguage } from '@club/ui-shared';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { createContext, runInContext } from 'node:vm';
import { describe, expect, it } from 'vitest';

const read = (file: string) => readFileSync(path.join(import.meta.dirname, '..', file), 'utf8');

function boot(stored: Record<string, string> | 'blocked', device = { dark: false, locale: 'en' }) {
  const classes = new Set<string>();
  const documentElement = {
    lang: 'en',
    classList: {
      toggle: (name: string, on: boolean) => (on ? classes.add(name) : classes.delete(name)),
    },
  };
  runInContext(
    read('public/preferences-boot.js'),
    createContext({
      document: { documentElement },
      localStorage: {
        getItem(key: string) {
          if (stored === 'blocked') throw new Error('blocked');
          return stored[key] ?? null;
        },
      },
      matchMedia: () => ({ matches: device.dark }),
      navigator: { language: device.locale },
    }),
  );
  return { dark: classes.has('dark'), lang: documentElement.lang };
}

describe('before the first paint', () => {
  it('is loaded by a blocking script in the head', () => {
    const head = read('index.html').split('</head>')[0];
    expect(head).toContain('<script src="/preferences-boot.js"></script>');
  });

  it.each([
    [undefined, false, false],
    [undefined, true, true],
    ['system', true, true],
    ['neon', true, true],
    ['dark', false, true],
    ['light', true, false],
  ])('theme %s on a device with dark=%s gives dark=%s', (theme, deviceDark, expected) => {
    const stored: Record<string, string> = theme ? { 'club.theme': theme } : {};
    expect(boot(stored, { dark: deviceDark, locale: 'en' }).dark).toBe(expected);
  });

  it.each(['en', 'en-PH', 'fil', 'fil-PH', 'tl_PH', 'ja', ''])(
    'reads the language "%s" as the app does',
    (locale) => {
      const expected = resolveLanguage(locale);
      expect(boot({}, { dark: false, locale }).lang).toBe(expected);
      if (locale) expect(boot({ 'club.language': locale }).lang).toBe(expected);
    },
  );

  it('follows the device when storage is switched off', () => {
    expect(boot('blocked', { dark: true, locale: 'fil' })).toEqual({ dark: true, lang: 'fil' });
  });
});
