import path from 'node:path';
import { detectPgMode, restoreDatabase } from './pg-tools';

// `pnpm restore <バックアップのファイル> [--clean]`: バックアップから、DB に復元する。
// 復元先は、環境変数 DATABASE_URL の DB。既定は、空の DB に戻す。すでにデータがある DB は、--clean を付けると、
// 既存のオブジェクトを削除してから戻す(元に戻せないので、先に、いまの状態のバックアップを取ること)
const args = process.argv.slice(2);
const clean = args.includes('--clean');
const file = args.find((a) => !a.startsWith('--'));
const databaseUrl = process.env.DATABASE_URL;

if (!file || !databaseUrl) {
  console.error('使い方: DATABASE_URL=<復元先> pnpm restore <バックアップのファイル> [--clean]');
  process.exit(1);
}

try {
  await restoreDatabase(databaseUrl, path.resolve(file), await detectPgMode(), { clean });
  console.log(`復元しました: ${file}`);
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
}
