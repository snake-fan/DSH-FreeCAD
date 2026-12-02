import { defineConfig } from '@playwright/test';
import { fileURLToPath } from 'node:url';

export default defineConfig({
  testDir: '.',
  testMatch: '*.spec.ts',
  workers: 1,
  timeout: 60000,
  outputDir: '../../.test-output/browser-results',
  reporter: 'list',
  use: {
    baseURL: 'http://127.0.0.1:43187',
    channel: 'chrome',
    headless: true,
    viewport: { width: 1180, height: 900 },
    launchOptions: { args: ['--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader'] },
  },
  webServer: {
    command: 'pnpm exec tsx tests/browser/server.ts',
    cwd: fileURLToPath(new URL('../..', import.meta.url)),
    url: 'http://127.0.0.1:43187',
    reuseExistingServer: false,
    timeout: 15000,
  },
});
