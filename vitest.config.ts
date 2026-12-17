import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    // Tests make temp dirs freely; this points them all at one folder per run and removes it afterwards.
    globalSetup: ["test/helpers/tmp.ts"],
  },
});
