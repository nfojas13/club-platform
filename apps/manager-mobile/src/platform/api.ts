// Expo's native fetch, by name: React Native's own fetch ignores `redirect: 'error'` and follows.
import { fetch } from 'expo/fetch';
import { createClient } from './client';
import { apiBaseUrl } from './config';
import { tokenStore } from './tokenStore';

// Metro writes the value into the bundle only when it is read by this exact expression.
const baseUrl = apiBaseUrl(process.env.EXPO_PUBLIC_API_URL, __DEV__);

export const api = createClient(baseUrl, __DEV__, {
  auth: { platform: 'mobile', tokenStore },
  fetch: (url, init) => fetch(url, init),
});
