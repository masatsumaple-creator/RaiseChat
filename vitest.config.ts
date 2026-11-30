import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    // 実 DB を使うテストは、ファイルごとに DB を作ってマイグレーションを流す。並列で動くと、既定の 5 秒を超えることがある
    testTimeout: 30_000,
    hookTimeout: 30_000,
    include: ['apps/**/*.test.{ts,tsx}', 'packages/**/*.test.ts'],
    exclude: ['**/node_modules/**', '**/dist/**'],
    // カバレッジ(設計書 §13 T45): pnpm test:coverage。数字は、CI に表示する(失敗の条件にはしない)。
    // 目標は、重要なロジックのファイルの、行 90% 以上(全体の数字には、こだわらない)
    coverage: {
      provider: 'v8',
      reporter: ['text-summary', 'json-summary'],
      reportsDirectory: 'coverage',
      include: ['apps/*/src/**/*.{ts,tsx}', 'packages/*/src/**/*.ts'],
      exclude: [
        '**/*.test.{ts,tsx}',
        '**/test/**',
        '**/*.d.ts',
        'apps/server/src/e2e.ts',
        'apps/server/src/index.ts',
        'apps/server/src/**/*-cli.ts',
        'apps/web/src/main.tsx',
      ],
    },
  },
});
