import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

const root = fileURLToPath(new URL("../../", import.meta.url));

export default defineConfig({
  root,
  resolve: {
    alias: {
      "@": fileURLToPath(new URL("../../apps/mobile/src", import.meta.url)),
    },
  },
  test: {
    environment: "node",
    include: process.env.CINDY_DEVICE_LINK_TEST_MODE === "interop"
      ? ["scripts/device-link/interop.test.ts"]
      : [
          "scripts/device-link/reconnect.test.ts",
          "scripts/device-link/backgroundKeepAlive.test.ts",
          "scripts/device-link/connectionPressure.test.ts",
          "scripts/device-link/connectionReport.test.mjs",
          "packages/agent-net/src/__tests__/sessionLanes.test.ts",
          "packages/agent-net/src/__tests__/sessionReadPressure.test.ts",
          "packages/device-link/src/__tests__/fileTransferPolicy.test.ts",
        ],
    pool: "threads",
    maxWorkers: 1,
    testTimeout: 15_000,
    hookTimeout: 10_000,
  },
});
