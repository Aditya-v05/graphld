import { defineConfig } from 'vitest/config';
import react from '@vitejs/plugin-react';
import { fileURLToPath } from 'node:url';

/**
 * A second runner, with a DOM.
 *
 * The root suite stays `environment: 'node'` and keeps testing the pure modules. This one
 * exists for a single reason: the design makes the lead list the accessible surface —
 * a 3D force graph cannot be keyboard-navigated or read aloud — and "every lead is
 * reachable without a mouse" is a promise that can only be checked against real DOM.
 */
export default defineConfig({
  plugins: [react()],
  resolve: { alias: { '@core': fileURLToPath(new URL('../src', import.meta.url)) } },
  test: {
    environment: 'jsdom',
    include: ['src/**/*.test.tsx'],
    setupFiles: ['src/test-setup.ts'],
    globals: true,
  },
});
