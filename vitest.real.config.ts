import { defineConfig } from "vitest/config";

// Runs against a real Redmine. Needs REDMINE_URL, REDMINE_API_KEY and REDMINE_TEST_PROJECT.
// It creates and edits issues in that project, so point it at a test project only.
export default defineConfig({
  test: {
    include: ["test/real/**/*.test.ts"],
    testTimeout: 60_000,
    fileParallelism: false,
  },
});
