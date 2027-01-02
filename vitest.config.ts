import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    globals: true,
    environment: "node",
    exclude: ["**/dist/**", ".flue-dist/**", "node_modules/**", "compat/**", ".claude/worktrees/**"]
  }
});
