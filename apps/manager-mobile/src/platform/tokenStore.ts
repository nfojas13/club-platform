import type { RefreshTokenStore } from '@club/api-client';
import * as SecureStore from 'expo-secure-store';

const KEY = 'refreshToken';
// Keychain or Keystore. The token is not copied to another device by a backup.
const OPTIONS = { keychainAccessible: SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY };

export const tokenStore: RefreshTokenStore = {
  read: async () => (await SecureStore.getItemAsync(KEY, OPTIONS)) ?? undefined,
  write: (token) => SecureStore.setItemAsync(KEY, token, OPTIONS),
  clear: () => SecureStore.deleteItemAsync(KEY, OPTIONS),
};
