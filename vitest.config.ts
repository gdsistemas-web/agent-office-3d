import { defineConfig } from 'vitest/config';

export default defineConfig({
  define: {
    __DEPLOY_TARGET__: JSON.stringify('local'),
    __OFFICE_ONLY__: JSON.stringify(false),
    __APP_VERSION__: JSON.stringify('test'),
  },
  test: {
    include: ['tests/**/*.test.ts', 'tests/**/*.test.mjs', 'src/**/*.test.ts', 'src/**/*.test.tsx'],
    environment: 'node',
    testTimeout: 20000,
  },
});
