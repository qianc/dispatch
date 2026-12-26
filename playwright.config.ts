import { readdirSync } from 'node:fs';
import { defineConfig, devices } from '@playwright/test';

const specs = readdirSync(new URL('./e2e', import.meta.url)).filter((f) => f.endsWith('.spec.ts')).sort();

export default defineConfig({
  testDir: 'e2e',
  timeout: 30_000,
  // one check can wait for several steps of the fake agent, each a process: more than 5 s on a busy machine
  expect: { timeout: 10_000 },
  globalSetup: './e2e/setup.ts',
  // on GitHub (DISP-330), also an HTML report for the failure artifact; local runs keep the default reporter
  reporter: process.env.CI ? [['list'], ['html', { open: 'never' }]] : undefined,
  use: {
    ...devices['iPhone 14'],
    launchOptions: { executablePath: process.env.CHROMIUM_PATH || undefined },
  },
  // A project per spec file: Playwright gives a project workers of its own, and each of those has its own server
  // (e2e/fixtures.ts). With one project, how many files share a server depends on the cores of the machine, and
  // one file finds the sessions and plans of another (DISP-331).
  projects: specs.map((f) => ({ name: f.replace('.spec.ts', ''), testMatch: `**/${f}`, use: { browserName: 'chromium' as const } })),
});
