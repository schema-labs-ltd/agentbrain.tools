import { defineConfig } from "vitest/config";

export default defineConfig({
  test: process.env.CI === "true" ? {
    reporters: [
      "default",
      ...(process.env.GITHUB_ACTIONS === "true" ? ["github-actions" as const] : []),
      ["junit", { outputFile: "test-results/vitest.xml", includeConsoleOutput: false }],
    ],
  } : {},
});
