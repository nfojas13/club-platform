import type { ConfigContext, ExpoConfig } from 'expo/config';

/**
 * The Android and iOS projects are generated from this file (`expo prebuild`) and are not committed.
 *
 * Cleartext HTTP: Android decides by build type (only the generated debug manifest allows it). iOS has
 * one Info.plist for all build types, so it is allowed only with APP_VARIANT=development, which the
 * `development` profile of eas.json sets. Leaving it out gives the strict setting.
 */
export default ({ config }: ConfigContext): ExpoConfig => {
  const development = process.env.APP_VARIANT === 'development';
  return {
    ...config,
    name: 'Club Manager',
    slug: 'club-manager',
    version: '0.0.0',
    scheme: 'clubmanager',
    // Phones and tablets turn; the layout follows the window.
    orientation: 'default',
    userInterfaceStyle: 'automatic',
    platforms: ['ios', 'android'],
    ios: {
      bundleIdentifier: 'com.clubplatform.manager',
      supportsTablet: true,
      infoPlist: {
        NSAppTransportSecurity: {
          NSAllowsArbitraryLoads: false,
          NSAllowsLocalNetworking: development,
        },
      },
    },
    android: {
      package: 'com.clubplatform.manager',
      // Template permissions the app does not use. The debug manifest keeps what development needs.
      blockedPermissions: [
        'android.permission.SYSTEM_ALERT_WINDOW',
        'android.permission.READ_EXTERNAL_STORAGE',
        'android.permission.WRITE_EXTERNAL_STORAGE',
      ],
    },
    plugins: [
      // No /_sitemap screen: it is in English and any app link could open it.
      ['expo-router', { sitemap: false }],
      'expo-localization',
      'expo-secure-store',
      './plugins/short-native-build-path.cjs',
    ],
  };
};
