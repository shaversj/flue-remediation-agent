import { defineConfig } from "vitest/config";
export default defineConfig({
  test: {
    include: ["evals/repair.eval.ts"],
    testTimeout: 1500000,
    fileParallelism: false,
    retry: 0,
  },
});
