import { defineConfig, devices } from "@playwright/test";

const baseURL = process.env.MUDLEASE_E2E_URL;
if (!baseURL) throw new Error("Set MUDLEASE_E2E_URL to the deployed URL printed by `aws amplifygen3 deployment get`.");

export default defineConfig({
  testDir: "e2e",
  testMatch: "**/*.e2e.ts",
  // Every test opens a live drill on the shared SQS queue pool; run them one at a time.
  workers: 1,
  fullyParallel: false,
  retries: 0,
  timeout: 180_000,
  expect: { timeout: 15_000 },
  reporter: [["list"], ["json", { outputFile: process.env.MUDLEASE_E2E_JSON ?? "test-results/e2e.json" }]],
  use: {
    baseURL,
    actionTimeout: 20_000,
    trace: "retain-on-failure",
    screenshot: "only-on-failure",
    locale: "zh-TW",
    timezoneId: "Asia/Taipei",
  },
  projects: [
    { name: "desktop", use: { ...devices["Desktop Chrome"], viewport: { width: 1440, height: 900 } }, grepInvert: /@mobile/ },
    {
      name: "mobile-390",
      use: { ...devices["Desktop Chrome"], viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true },
      grep: /@mobile/,
    },
  ],
});
