import { defineConfig } from 'vitest/config';
import path from 'path';

export default defineConfig({
  test: {
    environment: 'jsdom',
    include: ['tests/**/*.test.ts', 'tests/**/*.test.tsx'],
    exclude: ['tests/decoder.test.ts', 'tests/decoderChunks.test.ts', 'tests/flacSeek.test.ts', 'tests/trackAnalysisDecode.test.ts', 'tests/browser/**'],
    globals: true,
    setupFiles: ['./tests/setup.ts'],
    pool: 'forks',
    maxWorkers: 2,
  },
  resolve: {
    alias: {
      '@': path.resolve(__dirname, 'src'),
    },
  },
});
