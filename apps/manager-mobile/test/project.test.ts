import { existsSync } from 'node:fs';
import path from 'node:path';
import { resources } from '@club/ui-shared';
import type { ConfigContext } from 'expo/config';
import { afterEach, describe, expect, it, vi } from 'vitest';
import appConfig from '../app.config';
import { TABS } from '../src/tabs';

const config = () => appConfig({ config: {} } as ConfigContext);

describe('tabs', () => {
  it('are the five of spec 4.2, in order, each with a name and a screen', () => {
    expect(TABS.map((tab) => tab.key)).toEqual(Object.keys(resources.en.tabs));
    for (const { route } of TABS) {
      expect(existsSync(path.join(import.meta.dirname, '../app/(tabs)', `${route}.tsx`))).toBe(
        true,
      );
    }
  });
});

describe('app config', () => {
  afterEach(() => vi.unstubAllEnvs());

  const transport = () => config().ios?.infoPlist?.NSAppTransportSecurity as unknown;

  it('keeps iOS strict unless the build is a development build', () => {
    vi.stubEnv('APP_VARIANT', undefined);
    expect(transport()).toEqual({
      NSAllowsArbitraryLoads: false,
      NSAllowsLocalNetworking: false,
    });
    vi.stubEnv('APP_VARIANT', 'development');
    expect(transport()).toEqual({
      NSAllowsArbitraryLoads: false,
      NSAllowsLocalNetworking: true,
    });
  });

  it('follows the device theme and turns', () => {
    expect(config()).toMatchObject({ userInterfaceStyle: 'automatic', orientation: 'default' });
  });
});
