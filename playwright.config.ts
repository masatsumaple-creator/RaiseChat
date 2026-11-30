import { defineConfig, devices } from '@playwright/test';

// E2E テスト用の専用ポート(開発用の 3000 / 5173 と、ぶつからないようにする)
const SERVER_PORT = 3100;
const WEB_PORT = 5273;

export default defineConfig({
  testDir: 'e2e',
  // 2 人の画面で操作する流れが長く、WebKit・Firefox は、開発用サーバー(Vite)の初回の読み込みが遅いため、既定の 30 秒より長くする
  timeout: 60_000,
  fullyParallel: false,
  workers: 1,
  retries: process.env['CI'] ? 1 : 0,
  reporter: process.env['CI'] ? 'github' : 'list',
  use: {
    baseURL: `http://localhost:${WEB_PORT}`,
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
  },
  // 互換性(設計書 §13 T45): 主要なフローを、3 つのエンジンで通す。
  // エンジンごとの差で通らないテストは、テストの中に、理由を書いて、そのエンジンだけ除く(test.skip。黙って飛ばさない)。
  // 絞って実行: pnpm test:e2e --project=firefox
  projects: [
    { name: 'chromium', use: { ...devices['Desktop Chrome'] } },
    // Firefox・WebKit は、前面にない相手のページの、タイマー・描画が間引かれる(1 秒単位)。反映が、数段、続くと、既定の 5 秒の待ちを超えるため、10 秒にする
    // (実際の利用は、前面のタブなので、遅くならない。Chromium は、間引かれず、5 秒のまま)
    { name: 'firefox', use: { ...devices['Desktop Firefox'] }, expect: { timeout: 10_000 } },
    { name: 'webkit', use: { ...devices['Desktop Safari'] }, expect: { timeout: 10_000 } },
  ],
  webServer: [
    {
      // 専用の DB を作り直して、サーバーを起動する(apps/server/src/e2e.ts)
      command: 'pnpm --filter @raisechat/server e2e',
      env: { PORT: String(SERVER_PORT), ALLOWED_ORIGIN: `http://localhost:${WEB_PORT}` },
      url: `http://localhost:${SERVER_PORT}/health`,
      reuseExistingServer: false,
      stdout: 'pipe',
      stderr: 'pipe',
      timeout: 60_000,
    },
    {
      command: 'pnpm --filter @raisechat/web dev',
      env: { WEB_PORT: String(WEB_PORT), API_TARGET: `http://localhost:${SERVER_PORT}` },
      url: `http://localhost:${WEB_PORT}`,
      reuseExistingServer: false,
      stdout: 'pipe',
      stderr: 'pipe',
      timeout: 60_000,
    },
  ],
});
