import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { sentryVitePlugin } from '@sentry/vite-plugin';
import helpersPlugin from './scripts/vite-helpers-plugin.mjs';

// Source maps are generated and uploaded to Sentry only when a token is
// present (SENTRY_AUTH_TOKEN, SENTRY_ORG, SENTRY_PROJECT in the shell —
// the token is a secret and must never live in the repo). Without the
// token the build is unchanged and no .map files land in dist/.
const uploadToSentry = !!process.env.SENTRY_AUTH_TOKEN;

export default defineConfig({
  plugins: [
    react(),
    // Build only: joins the 9 helper scripts into assets/helpers-<hash>.js.
    helpersPlugin(),
    ...(uploadToSentry
      ? [sentryVitePlugin({
          sourcemaps: { filesToDeleteAfterUpload: 'dist/**/*.map' },
        })]
      : []),
  ],
  base: '/',
  root: '.',
  build: {
    outDir: 'dist',
    sourcemap: uploadToSentry ? 'hidden' : false,
    // Firebase (from src/firebase-global.js) in its own assets/firebase-<hash>.js,
    // so a React-only change does not make phones download it again.
    // Vite 8 / Rolldown names: rolldownOptions + output.codeSplitting
    // (rollupOptions and manualChunks are deprecated there).
    rolldownOptions: {
      output: {
        codeSplitting: {
          groups: [
            { name: 'firebase', test: /node_modules[\\/](firebase|@firebase|idb)[\\/]/ },
          ],
        },
      },
    },
  },
  server: {
    open: '/',
  },
});
