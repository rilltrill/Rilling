import { defineConfig, devices } from '@playwright/test';

/**
 * Browser tests. They run against the built app served by `vite preview`, service worker and all,
 * so build first:  npx vite build && npm run e2e
 */
const PORT = 4173;

/**
 * Set E2E_BASE_URL to test a site that is already being served (another local build, or the
 * published one) instead of starting `vite preview` here. It must end with a slash.
 */
const external = process.env.E2E_BASE_URL;

export default defineConfig({
  testDir: 'e2e',
  fullyParallel: true,
  forbidOnly: !!process.env.CI,
  retries: process.env.CI ? 1 : 0,
  reporter: process.env.CI ? [['list'], ['html', { open: 'never' }]] : 'list',
  timeout: 60_000,
  use: {
    baseURL: external ?? `http://localhost:${PORT}/`,
    trace: 'retain-on-failure',
  },
  projects: [
    { name: 'desktop', use: { ...devices['Desktop Chrome'] } },
    { name: 'phone', use: { ...devices['Pixel 7'] } },
  ],
  ...(external
    ? {}
    : {
        webServer: {
          command: `npx vite preview --port ${PORT} --strictPort`,
          url: `http://localhost:${PORT}/`,
          reuseExistingServer: !process.env.CI,
          timeout: 30_000,
        },
      }),
});
