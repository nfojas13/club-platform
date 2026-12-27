/// <reference types="node" />
import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import path from 'node:path';
import { defineConfig, loadEnv, type Plugin } from 'vite';
import { VitePWA } from 'vite-plugin-pwa';

/** Paths the server answers. The service worker must never answer them with the app. */
const SERVER_PATHS = /^\/(api|ws|health|metrics|__proxy)(\/|\?|$)/;

/** A production build that pulled in development-only code (the sample profile) fails. */
const noDevelopmentCode: Plugin = {
  name: 'club:no-development-code',
  apply: 'build',
  generateBundle(_options, bundle) {
    for (const output of Object.values(bundle)) {
      if (output.type !== 'chunk') continue;
      const found = output.moduleIds.find((id) => id.replaceAll('\\', '/').includes('/src/dev/'));
      if (found) this.error(`Development-only code in the production build: ${found}`);
    }
  },
};

export default defineConfig(({ command, mode }) => {
  // Only the API port is read from the repository's .env; nothing else reaches this process.
  const env =
    command === 'serve'
      ? loadEnv(mode, path.resolve(import.meta.dirname, '../..'), 'API_PORT')
      : {};
  const server = `http://127.0.0.1:${process.env.API_PORT ?? env.API_PORT ?? '3000'}`;

  return {
    define: {
      // Decided by the command, not by NODE_ENV or --mode, so no build can turn it on.
      __SAMPLE_PROFILE__: JSON.stringify(
        command === 'serve' && mode !== 'production' && process.env.SAMPLE_PROFILE === '1',
      ),
    },
    server: {
      // The origin is listed in AUTH_ALLOWED_ORIGINS, so the port must not move by itself.
      port: 5173,
      strictPort: true,
      // Same origin as in production: the browser only ever talks to this server.
      proxy: { '/api': server, '/ws': { target: server, ws: true } },
    },
    plugins: [
      react(),
      tailwindcss(),
      noDevelopmentCode,
      VitePWA({
        // A new version waits until every tab is closed or the operator asks for it (src/update),
        // so a form is never reloaded away.
        registerType: 'prompt',
        injectRegister: 'script-defer',
        manifest: {
          name: 'Club Manager',
          short_name: 'Club Manager',
          start_url: '/',
          display: 'standalone',
          background_color: '#ffffff',
          theme_color: '#1d4ed8',
          icons: [
            { src: '/icons/icon-192.png', sizes: '192x192', type: 'image/png' },
            { src: '/icons/icon-512.png', sizes: '512x512', type: 'image/png' },
            {
              src: '/icons/icon-512.png',
              sizes: '512x512',
              type: 'image/png',
              purpose: 'maskable',
            },
          ],
        },
        workbox: {
          // Only the built files of the app are cached. There is deliberately no runtimeCaching:
          // API responses carry personal and money data and must always come from the server.
          globPatterns: ['**/*.{js,css,html,png,svg,webmanifest}'],
          navigateFallback: '/index.html',
          navigateFallbackDenylist: [SERVER_PATHS],
          cleanupOutdatedCaches: true,
        },
      }),
    ],
  };
});
