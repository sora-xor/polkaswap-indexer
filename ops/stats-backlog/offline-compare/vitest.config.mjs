// Runs only the offline comparison specs. Use run-tests.sh, which places a copy of this checkout next to the
// release's locked node_modules so the specs resolve exactly the branch's dependencies.
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';

import { defineConfig } from 'vitest/config';

export default defineConfig({
  cacheDir: process.env.OFFLINE_COMPARE_CACHE_DIR ?? resolve(tmpdir(), 'offline-compare-vite-cache'),
  resolve: {
    dedupe: ['graphql'],
    alias: [{ find: /^graphql$/, replacement: resolve(process.cwd(), 'node_modules/graphql/index.js') }],
  },
  test: {
    environment: 'node',
    include: ['ops/stats-backlog/offline-compare/test/**/*.spec.ts'],
    fileParallelism: false,
  },
});
