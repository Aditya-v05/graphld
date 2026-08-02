import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { fileURLToPath } from 'node:url';

export default defineConfig({
  plugins: [react()],
  resolve: {
    alias: {
      // The payload contract lives in src/web/payload.ts and is imported by both sides of
      // the wire. Aliasing rather than copying is the point — see the spec's repo shape.
      '@core': fileURLToPath(new URL('../src', import.meta.url)),
    },
  },
  server: { port: 5273 },
});
