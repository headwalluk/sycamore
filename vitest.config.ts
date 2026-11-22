import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    environment: "node",
    include: ["tests/**/*.test.ts"],
    env: {
      NODE_ENV: "test",
      // Keep test output clean — only surface errors.
      LOG_LEVEL: "error",
    },
  },
});
