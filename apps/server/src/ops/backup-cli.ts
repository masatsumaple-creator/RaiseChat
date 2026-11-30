import path from 'node:path';
import { runBackup } from './backup';
import { detectPgMode } from './pg-tools';

// `pnpm backup`: DB のバックアップを取る。
// 環境変数: DATABASE_URL(必須)、BACKUP_DIR(既定 ./backups)、BACKUP_KEEP(残す世代の数。既定 7)
const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) {
  console.error('環境変数 DATABASE_URL が必要です');
  process.exit(1);
}

try {
  const { file, removed } = await runBackup({
    databaseUrl,
    backupDir: path.resolve(process.env.BACKUP_DIR ?? './backups'),
    keep: Number(process.env.BACKUP_KEEP ?? 7),
    mode: await detectPgMode(),
  });
  console.log(`バックアップを作りました: ${file}`);
  if (removed.length > 0) console.log(`古い世代を削除しました: ${removed.join(', ')}`);
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
}
