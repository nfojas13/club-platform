// P1-29: the insecure-connection switch exists only in development builds, redirects are not
// followed, and the app talks to the server through the shared API client with Expo's fetch.
// The permission, plugin, build profile and keychain checks come from the security audit.
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import type { FetchLike } from '@club/api-client';
import type { ConfigContext } from 'expo/config';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import appConfig from '../app.config';
import { checkServer } from '../src/features/server-status/checkServer';
import { tokenStore } from '../src/platform/tokenStore';

const expoFetch = vi.hoisted(() => vi.fn());
const secureStore = vi.hoisted(() => ({
  WHEN_UNLOCKED_THIS_DEVICE_ONLY: 6,
  getItemAsync: vi.fn(),
  setItemAsync: vi.fn(),
  deleteItemAsync: vi.fn(),
}));
vi.mock('expo/fetch', () => ({ fetch: expoFetch }));
vi.mock('expo-secure-store', () => secureStore);

const root = path.join(import.meta.dirname, '..');
const read = (file: string) => readFileSync(path.join(root, file), 'utf8');

interface Native {
  ios: { infoPlist: { NSAppTransportSecurity: Record<string, unknown> } };
  android: { manifest: { manifest: { application: { $: Record<string, string> }[] } } };
}

/** What `expo prebuild` would write, from the config and every plugin. Nothing is written. */
function native(variant: string | undefined): Native {
  const cli = createRequire(import.meta.url).resolve('expo/bin/cli');
  const env = { ...process.env, CI: '1', EXPO_OFFLINE: '1', APP_VARIANT: variant };
  const json = execFileSync(process.execPath, [cli, 'config', '--type', 'introspect', '--json'], {
    cwd: root,
    env,
    encoding: 'utf8',
  });
  return (JSON.parse(json) as { _internal: { modResults: Native } })._internal.modResults;
}

describe('generated native settings', () => {
  let release: Native;
  let development: Native;
  beforeAll(() => {
    release = native(undefined);
    development = native('development');
  }, 60_000);

  it('iOS release allows no cleartext at all, development allows the local network', () => {
    expect(release.ios.infoPlist.NSAppTransportSecurity).toEqual({
      NSAllowsArbitraryLoads: false,
      NSAllowsLocalNetworking: false,
    });
    expect(development.ios.infoPlist.NSAppTransportSecurity).toEqual({
      NSAllowsArbitraryLoads: false,
      NSAllowsLocalNetworking: true,
    });
  });

  // Android allows cleartext only through the debug build type's manifest, which prebuild takes
  // from Expo's template. The main manifest, used by release builds, must not ask for it.
  it('Android main manifest has no cleartext switch, whatever the variant', () => {
    for (const { android } of [release, development]) {
      const application = android.manifest.manifest.application[0]?.$;
      expect(application).toBeDefined();
      expect(application).not.toHaveProperty('android:usesCleartextTraffic');
      expect(application).not.toHaveProperty('android:networkSecurityConfig');
    }
  });
});

describe('app config', () => {
  const config = () => appConfig({ config: {} } as ConfigContext);

  it('blocks exactly the three unused Android permissions', () => {
    expect([...(config().android?.blockedPermissions ?? [])].sort()).toEqual([
      'android.permission.READ_EXTERNAL_STORAGE',
      'android.permission.SYSTEM_ALERT_WINDOW',
      'android.permission.WRITE_EXTERNAL_STORAGE',
    ]);
  });

  // The plugin keeps the stored token out of Android's backups.
  it('includes the expo-secure-store plugin', () => {
    expect(config().plugins).toContain('expo-secure-store');
  });
});

describe('build profiles', () => {
  type Profile = { env?: Record<string, string>; extends?: string };
  const { build } = JSON.parse(read('eas.json')) as { build: Record<string, Profile> };
  /** A profile's variables with those of the profiles it extends. */
  const env = (name: string): Record<string, string> => {
    const profile = build[name];
    return { ...(profile?.extends ? env(profile.extends) : {}), ...profile?.env };
  };

  it('only development profiles set the variant that allows cleartext', () => {
    expect(Object.keys(build).filter((name) => env(name).APP_VARIANT === 'development')).toEqual([
      'development',
      'development-simulator',
    ]);
  });

  it.each(['preview', 'production'])('%s sets no variant and only an https address', (name) => {
    expect(build).toHaveProperty(name);
    expect(env(name)).not.toHaveProperty('APP_VARIANT');
    expect(env(name).EXPO_PUBLIC_API_URL ?? 'https://unset.example').toMatch(/^https:\/\//);
  });

  it("never switches back to React Native's fetch, which follows redirects", () => {
    expect(read('eas.json')).not.toContain('EXPO_PUBLIC_USE_RN_FETCH');
  });
});

describe('the refresh token', () => {
  const options = { keychainAccessible: secureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY };

  it('stays on this device: read, write and clear all ask for it', async () => {
    secureStore.getItemAsync.mockResolvedValue(null);
    await expect(tokenStore.read()).resolves.toBeUndefined();
    await tokenStore.write('token');
    await tokenStore.clear();
    expect(secureStore.getItemAsync).toHaveBeenCalledWith(expect.any(String), options);
    expect(secureStore.setItemAsync).toHaveBeenCalledWith(expect.any(String), 'token', options);
    expect(secureStore.deleteItemAsync).toHaveBeenCalledWith(expect.any(String), options);
  });
});

describe("the app's API client", () => {
  const platformFetch = vi.fn(() => Promise.reject(new Error("React Native's fetch was used")));
  const load = async (development: boolean, url: string | undefined) => {
    vi.resetModules();
    vi.stubGlobal('__DEV__', development);
    vi.stubEnv('EXPO_PUBLIC_API_URL', url);
    return (await import('../src/platform/api')).api;
  };
  const reply = (status: number, body: string) => ({
    status,
    headers: { get: () => null },
    text: () => Promise.resolve(body),
  });

  beforeEach(() => {
    vi.stubGlobal('fetch', platformFetch);
    expoFetch.mockReset().mockResolvedValue(reply(200, '{"status":"ok"}'));
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  it("asks through Expo's fetch, refusing redirects, without a token or cookies", async () => {
    const api = await load(false, 'https://club.example/api/v1');
    await expect(checkServer(api)).resolves.toBe('working');
    const [url, init] = expoFetch.mock.calls[0] as Parameters<FetchLike>;
    expect(url).toBe('https://club.example/api/v1/status');
    expect(init).toMatchObject({ method: 'GET', redirect: 'error', credentials: 'omit' });
    expect(Object.keys(init.headers)).toEqual(['Accept']);
    expect(platformFetch).not.toHaveBeenCalled();
  });

  it('refuses redirects on every request, sign-in included', async () => {
    const api = await load(false, 'https://club.example/api/v1');
    expoFetch.mockResolvedValue(reply(401, '{"code":"invalid_credentials","status":401}'));
    await expect(
      api?.session.signIn({ username: 'ana', password: 'correct horse battery' }),
    ).rejects.toThrow();
    await checkServer(api);
    const calls = expoFetch.mock.calls as Parameters<FetchLike>[];
    expect(calls.map(([, init]) => init.method)).toEqual(['POST', 'GET']);
    expect(calls.map(([, init]) => init.redirect)).toEqual(['error', 'error']);
    expect(platformFetch).not.toHaveBeenCalled();
  });

  it('refuses http to another computer in a release build only', async () => {
    await expect(load(false, 'http://192.168.1.10:3000/api/v1')).resolves.toBeUndefined();
    await expect(load(true, 'http://192.168.1.10:3000/api/v1')).resolves.toBeDefined();
  });

  it('has no default address in a release build', async () => {
    await expect(load(false, undefined)).resolves.toBeUndefined();
    await expect(load(true, undefined)).resolves.toBeDefined();
  });
});
