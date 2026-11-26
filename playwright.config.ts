import { defineConfig } from '@playwright/test';

const url = 'http://127.0.0.1:4173';

export default defineConfig({
  testDir: './e2e',
  use: { baseURL: url, trace: 'retain-on-failure' },
  webServer: { command: 'node node_modules/vite/bin/vite.js --host 127.0.0.1 --port 4173 --strictPort --bypass-lock', url },
  projects: [
    { name: 'chromium-1440', use: { browserName: 'chromium', viewport: { width: 1440, height: 900 } } },
    { name: 'chromium-1280', use: { browserName: 'chromium', viewport: { width: 1280, height: 800 } } },
    { name: 'chromium-1024', use: { browserName: 'chromium', viewport: { width: 1024, height: 720 } } },
    ...(process.env.POSTCODE_CROSS_BROWSER === '1' ? [
      { name: 'firefox', use: { browserName: 'firefox' as const, viewport: { width: 1440, height: 900 } } },
      { name: 'webkit', use: { browserName: 'webkit' as const, viewport: { width: 1440, height: 900 } } },
    ] : []),
  ],
});
