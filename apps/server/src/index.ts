import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { buildApp } from './app';
import { loadConfig } from './config';
import { createDb } from './db/client';
import { createShutdown } from './shutdown';
import { startDeletionWorker } from './storage/deletion-queue';
import { LocalDiskStorage } from './storage/storage';

// サーバーの起動。環境変数は、`node --env-file-if-exists=../../.env` で読み込む(package.json の dev / start)。
// 必須の環境変数が欠けていたら、ここで、分かりやすいエラーで止まる
let config;
try {
  config = loadConfig();
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
}

// 画面のビルド: 本番は、既定で apps/web/dist から配信する。開発は、Vite の開発サーバーが配信するので、配信しない
const defaultWebDist = fileURLToPath(new URL('../../web/dist', import.meta.url));
const webDistDir = config.webDistDir ?? (config.isProduction ? defaultWebDist : undefined);
if (webDistDir && !existsSync(`${webDistDir}/index.html`)) {
  console.error(
    `画面のビルドが見つかりません(${webDistDir})。先に、pnpm build を実行してください(WEB_DIST_DIR で場所を変えられます)`,
  );
  process.exit(1);
}

const { db, client } = createDb(config.databaseUrl);
const storage = new LocalDiskStorage(config.storageDir);
const app = buildApp({ config, db, storage, webDistDir });

// 削除キューを、1 分ごとに処理する(失敗した実体の削除を、再試行する)
const deletionWorker = startDeletionWorker(db, storage, {
  onError: (error, key) => app.log.error({ err: error, storageKey: key }, '実体の削除に失敗'),
});

try {
  await app.listen({ port: config.port, host: '0.0.0.0' });
} catch (error) {
  app.log.error(error);
  process.exit(1);
}

// 終了の合図(SIGTERM・Ctrl+C)で、新しい接続を止め、処理中を終え、WebSocket と DB を閉じてから、終了する
const shutdown = createShutdown({
  app,
  deletionWorker,
  closeIdleConnections: () => app.server.closeIdleConnections(),
  closeDb: () => client.end(),
  exit: (code) => process.exit(code),
});
for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.on(signal, () => void shutdown(signal));
}
