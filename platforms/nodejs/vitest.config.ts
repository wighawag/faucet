import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    // every test binds the same anvil ports, so files and tests run one at a time
    fileParallelism: false,
    testTimeout: 60000,
    hookTimeout: 30000,
  },
});
