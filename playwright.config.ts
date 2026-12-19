import { defineConfig, devices } from '@playwright/test';

const port = 4173;
/** The web app's dev and preview servers proxy relay paths here. */
const relayPort = 8787;

export default defineConfig({
  testDir: './e2e',
  forbidOnly: Boolean(process.env.CI),
  retries: process.env.CI ? 1 : 0,
  reporter: process.env.CI ? [['github'], ['list']] : 'list',
  use: {
    baseURL: `http://127.0.0.1:${port}`,
    headless: true,
    trace: 'retain-on-failure',
  },
  projects: [{ name: 'chromium', use: { ...devices['Desktop Chrome'] } }],
  webServer: [
    {
      // The relay the app talks to through the preview server's proxy. In-memory storage keeps
      // runs independent of each other.
      command: 'pnpm --filter @mergeline/relay exec tsx src/index.ts',
      url: `http://127.0.0.1:${relayPort}/healthz`,
      env: { PORT: String(relayPort), HOST: '127.0.0.1', SQLITE_PATH: ':memory:' },
      reuseExistingServer: !process.env.CI,
      timeout: 60_000,
    },
    {
      command: `pnpm --filter @mergeline/web build && pnpm --filter @mergeline/web preview --host 127.0.0.1 --port ${port}`,
      url: `http://127.0.0.1:${port}`,
      reuseExistingServer: !process.env.CI,
      timeout: 120_000,
    },
  ],
});
