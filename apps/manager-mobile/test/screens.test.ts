// P1-29 acceptance: five placeholder tabs, shared strings, server health, theme and layout.
// The real components are rendered; only the native views and the router are replaced.
import { readdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { resources, type Language } from '@club/ui-shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createElement, type ComponentType, type ReactElement, type ReactNode } from 'react';
import { I18nextProvider } from 'react-i18next';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import TabsLayout from '../app/(tabs)/_layout';
import CustomersScreen from '../app/(tabs)/customers';
import MapScreen from '../app/(tabs)/index';
import MoreScreen from '../app/(tabs)/more';
import PosScreen from '../app/(tabs)/pos';
import ReportsScreen from '../app/(tabs)/reports';
import RootLayout from '../app/_layout';
import { colorsFor } from '../src/components/colors';
import { createI18n } from '../src/i18n';

const device = vi.hoisted(() => ({
  width: 390,
  height: 844,
  scheme: 'light',
  locale: 'en-PH',
}));

vi.mock('react-native', async () => {
  const { createElement: h } = await import('react');
  const view =
    (tag: string) =>
    ({ children, style, contentContainerStyle }: Record<string, unknown>) =>
      h(
        tag,
        { 'data-style': JSON.stringify([style, contentContainerStyle]) },
        children as ReactNode,
      );
  return {
    View: view('div'),
    Text: view('p'),
    ScrollView: view('main'),
    Pressable: view('button'),
    StyleSheet: { create: <T>(styles: T) => styles },
    AppState: { addEventListener: () => ({ remove: () => {} }) },
    useColorScheme: () => device.scheme,
    useWindowDimensions: () => ({ width: device.width, height: device.height }),
  };
});
vi.mock('expo-router', async () => {
  const { createElement: h } = await import('react');
  const Tabs = (props: { children: ReactNode; screenOptions: { tabBarPosition: string } }) =>
    h('nav', { 'data-position': props.screenOptions.tabBarPosition }, props.children);
  Tabs.Screen = ({ name, options }: { name: string; options: { title: string } }) =>
    h('a', { 'data-route': name }, options.title);
  return {
    Tabs,
    Stack: () => null,
    DefaultTheme: { dark: false, colors: {} },
    DarkTheme: { dark: true, colors: {} },
    ThemeProvider: ({ value }: { value: unknown }) =>
      h('aside', { 'data-theme': JSON.stringify(value) }),
  };
});
vi.mock('expo-status-bar', () => ({ StatusBar: () => null }));
vi.mock('expo-localization', () => ({ useLocales: () => [{ languageTag: device.locale }] }));
vi.mock('@expo/vector-icons/Ionicons', () => ({ default: () => null }));
vi.mock('../src/platform/api', () => ({ api: undefined }));

// react-dom is a dependency of the app; its types are not.
const { renderToStaticMarkup } = createRequire(import.meta.url)('react-dom/server') as {
  renderToStaticMarkup: (element: ReactElement) => string;
};
const unquote = (html: string) => html.replaceAll('&quot;', '"');

function render(screen: ComponentType, language: Language = 'en', state?: string) {
  const client = new QueryClient();
  if (state) client.setQueryData(['serverStatus'], state);
  return unquote(
    renderToStaticMarkup(
      createElement(
        I18nextProvider,
        { i18n: createI18n(language) },
        createElement(QueryClientProvider, { client }, createElement(screen)),
      ),
    ),
  );
}

const texts = (html: string) => [...html.matchAll(/>([^<>]+)</g)].map((match) => match[1]);

const SCREENS = [
  ['map', MapScreen],
  ['pos', PosScreen],
  ['customers', CustomersScreen],
  ['reports', ReportsScreen],
  ['more', MoreScreen],
] as const;

beforeEach(() => {
  Object.assign(device, { width: 390, height: 844, scheme: 'light', locale: 'en-PH' });
  vi.stubGlobal('__DEV__', false);
});
afterEach(() => vi.unstubAllGlobals());

describe('the five tabs', () => {
  const shown = (html: string) =>
    [...html.matchAll(/<a data-route="(\w+)">([^<]*)<\/a>/g)].map((m) => [m[1], m[2]]);

  it('are Map, POS, Customers, Reports, More, in that order', () => {
    expect(shown(render(TabsLayout))).toEqual([
      ['index', 'Map'],
      ['pos', 'POS'],
      ['customers', 'Customers'],
      ['reports', 'Reports'],
      ['more', 'More'],
    ]);
  });

  it('take their names from the shared strings in Filipino too', () => {
    expect(shown(render(TabsLayout, 'fil')).map(([, title]) => title)).toEqual(
      Object.values(resources.fil.tabs),
    );
  });

  it('have no sixth screen in the tab folder', () => {
    expect(readdirSync(path.join(import.meta.dirname, '../app/(tabs)')).sort()).toEqual(
      ['_layout', 'customers', 'index', 'more', 'pos', 'reports'].map((name) => `${name}.tsx`),
    );
  });

  it.each(SCREENS)('%s is a placeholder that shows server health', (_, screen) => {
    expect(texts(render(screen, 'en', 'working'))).toEqual([
      resources.en.serverStatus.working,
      resources.en.shell.comingSoon,
    ]);
  });
});

describe('server health on screen, from shared strings', () => {
  const cases = (language: Language) => {
    const { serverStatus, errors, common } = resources[language];
    return [
      [undefined, [serverStatus.checking]],
      ['working', [serverStatus.working]],
      ['notReady', [serverStatus.notReady, common.retry]],
      ['unreachable', [errors.network, common.retry]],
    ] as const;
  };

  it.each(['en', 'fil'] as const)('says each state in %s, retry only on failure', (language) => {
    for (const [state, expected] of cases(language)) {
      expect(texts(render(MapScreen, language, state))).toEqual([
        ...expected,
        resources[language].shell.comingSoon,
      ]);
    }
  });
});

describe('the date check', () => {
  it('is on More in development builds only', () => {
    expect(render(MoreScreen)).not.toContain('Asia/Manila');
    vi.stubGlobal('__DEV__', true);
    expect(render(MoreScreen)).toContain('Asia/Manila');
    expect(render(MapScreen)).not.toContain('Asia/Manila');
  });
});

describe('phone and tablet layouts', () => {
  it.each([
    ['phone upright', 390, 844, 'bottom'],
    ['phone on its side', 932, 430, 'bottom'],
    ['just under 600 dp', 599, 960, 'bottom'],
    ['small tablet', 600, 960, 'left'],
    ['tablet on its side', 1280, 800, 'left'],
    ['narrow split screen on a tablet', 400, 1280, 'bottom'],
  ])('%s (%i x %i) puts the tab bar at the %s', (_, width, height, position) => {
    Object.assign(device, { width, height });
    expect(render(TabsLayout)).toContain(`data-position="${position}"`);
  });

  it('limits the content width on a tablet only', () => {
    expect(render(MapScreen)).not.toContain('"maxWidth":640');
    Object.assign(device, { width: 800, height: 1280 });
    expect(render(MapScreen)).toContain('"maxWidth":640');
  });
});

describe('light and dark themes', () => {
  it.each(['light', 'dark'] as const)('%s colours the screens', (scheme) => {
    device.scheme = scheme;
    const html = render(MapScreen, 'en', 'working');
    const colors = colorsFor(scheme);
    const other = colorsFor(scheme === 'dark' ? 'light' : 'dark');
    for (const name of ['background', 'surface', 'text', 'muted', 'border'] as const) {
      expect(html).toContain(`"${colors[name]}"`);
    }
    expect(html).not.toContain(`"${other.surface}"`);
  });

  it.each(['light', 'dark'] as const)('%s reaches the navigation theme', (scheme) => {
    device.scheme = scheme;
    const html = renderToStaticMarkup(createElement(RootLayout));
    const theme = JSON.parse(unquote(/data-theme="([^"]*)"/.exec(html)?.[1] ?? '')) as {
      dark: boolean;
      colors: Record<string, string>;
    };
    const colors = colorsFor(scheme);
    expect(theme.dark).toBe(scheme === 'dark');
    expect(theme.colors).toMatchObject({
      background: colors.background,
      card: colors.surface,
      text: colors.text,
    });
  });
});
