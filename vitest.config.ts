import { defineConfig } from 'vitest/config';

// The test files share one database and clear it before each test, so they must run one at a time.
export default defineConfig({
  test: { fileParallelism: false },
});
