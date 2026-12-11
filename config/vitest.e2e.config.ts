import { defineConfig } from "vitest/config";

// Browser smoke tests: `npm run test:e2e` (needs Google Chrome, or set DOCAGENT_E2E_CHANNEL).
export default defineConfig({
  test: {
    include: ["tests/e2e/**/*.e2e.ts"],
    fileParallelism: false,
  },
});
