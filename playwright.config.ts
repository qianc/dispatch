import { defineConfig, devices } from '@playwright/test';

export default defineConfig({
  testDir: 'e2e',
  timeout: 30_000,
  globalSetup: './e2e/setup.ts',
  // on GitHub (DISP-330), also an HTML report for the failure artifact; local runs keep the default reporter
  reporter: process.env.CI ? [['list'], ['html', { open: 'never' }]] : undefined,
  use: {
    ...devices['iPhone 14'],
    launchOptions: { executablePath: process.env.CHROMIUM_PATH || undefined },
  },
  projects: [{ name: 'iphone', use: { browserName: 'chromium' } }],
});
