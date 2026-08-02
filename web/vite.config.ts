import { defineConfig, type Plugin } from 'vite';
import react from '@vitejs/plugin-react';
import { createReadStream, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join, normalize } from 'node:path';

const CORE = fileURLToPath(new URL('../src', import.meta.url));
const FIXTURES = fileURLToPath(new URL('../fixtures/web', import.meta.url));

/**
 * Serve `fixtures/web/` at `/fixtures` during development.
 *
 * Not `publicDir`, and not an import: the payload is 396kb of real people's names and it has
 * no business inside a bundle. Serving it from the dev server keeps it a runtime fetch, so
 * swapping in a real API is a change of URL rather than a change of shape.
 *
 * Only the two known filenames are served. A path parameter that reaches the filesystem is a
 * directory-traversal hole, and there is no reason to open one for two static files.
 */
const ALLOWED = new Set(['graph.json', 'events.jsonl']);

function serveFixtures(): Plugin {
  return {
    name: 'graphld-fixtures',
    configureServer(server) {
      server.middlewares.use('/fixtures', (req, res, next) => {
        const raw = (req.url ?? '/').split('?')[0] ?? '';
        const name = normalize(decodeURIComponent(raw)).replace(/^[/\\]+/, '');
        if (!ALLOWED.has(name)) {
          next();
          return;
        }
        const file = join(FIXTURES, name);
        if (!existsSync(file)) {
          res.statusCode = 404;
          res.end(`missing ${name} — run: npx tsx scripts/export-web-fixtures.ts`);
          return;
        }
        res.setHeader('Content-Type', name.endsWith('.json') ? 'application/json' : 'text/plain');
        createReadStream(file).pipe(res);
      });
    },
  };
}

export default defineConfig({
  plugins: [react(), serveFixtures()],
  resolve: {
    // The payload contract lives in src/web/ and is imported by both sides of the wire.
    // Aliasing rather than copying is the point — see the spec's repo shape.
    alias: { '@core': CORE },
  },
  server: { port: 5273 },
});
