import { defineConfig, devices } from '@playwright/test';

export default defineConfig({
  testDir: 'e2e',
  timeout: 30_000,
  globalSetup: './e2e/setup.ts',
  // on GitHub (DISP-330), also an HTML report for the failure artifact; local runs keep the default reporter
  reporter: process.env.CI ? [['list'], ['html', { open: 'never' }]] : undefined,
  // spec files on one Playwright worker share a server and its 3-slot fake worker, and leak into each other (DISP-331):
  // GitHub's 4 cores would give 2 workers; 8 is what a 16-core dev machine gets
  workers: process.env.CI ? 8 : undefined,
  use: {
    ...devices['iPhone 14'],
    launchOptions: { executablePath: process.env.CHROMIUM_PATH || undefined },
  },
  projects: [{ name: 'iphone', use: { browserName: 'chromium' } }],
});
