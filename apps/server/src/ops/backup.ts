import { chmod, mkdir, readdir, rename, rm } from 'node:fs/promises';
import path from 'node:path';
import { dumpDatabase, type PgMode } from './pg-tools';

/** バックアップのファイル名: raisechat-20260101-093000.dump(UTC。名前の順が、新しい順になる) */
const BACKUP_NAME = /^raisechat-\d{8}-\d{6}\.dump$/;

export function backupFileName(now: Date): string {
  const p = (n: number, width = 2) => String(n).padStart(width, '0');
  return (
    `raisechat-${p(now.getUTCFullYear(), 4)}${p(now.getUTCMonth() + 1)}${p(now.getUTCDate())}` +
    `-${p(now.getUTCHours())}${p(now.getUTCMinutes())}${p(now.getUTCSeconds())}.dump`
  );
}

/** バックアップのファイルを、新しい順に並べる */
export async function listBackups(backupDir: string): Promise<string[]> {
  let names: string[];
  try {
    names = await readdir(backupDir);
  } catch {
    return [];
  }
  return names
    .filter((n) => BACKUP_NAME.test(n))
    .sort()
    .reverse();
}

export interface BackupOptions {
  databaseUrl: string;
  backupDir: string;
  /** 残す世代の数(新しい順)。既定は 7 */
  keep?: number;
  mode: PgMode;
  now?: Date;
}

/**
 * DB のバックアップを取る(pg_dump)。
 * 書き込み中のファイルは、別の名前に書いて、終わってから、改名する(途中で失敗しても、壊れたバックアップが、残らない)。
 * 取れたら、古い世代を消す(keep 個だけ残す)。
 */
export async function runBackup(
  options: BackupOptions,
): Promise<{ file: string; removed: string[] }> {
  const keep = options.keep ?? 7;
  if (!Number.isInteger(keep) || keep < 1)
    throw new Error('残す世代の数(keep)は、1 以上の整数にしてください');
  // 全データを含むので、所有者だけが読める権限にする(Windows では、効かない)
  await mkdir(options.backupDir, { recursive: true, mode: 0o700 });

  const name = backupFileName(options.now ?? new Date());
  const final = path.join(options.backupDir, name);
  const partial = `${final}.partial`;
  try {
    await dumpDatabase(options.databaseUrl, partial, options.mode);
    await chmod(partial, 0o600);
    await rename(partial, final);
  } catch (error) {
    await rm(partial, { force: true });
    throw error;
  }

  const removed: string[] = [];
  for (const old of (await listBackups(options.backupDir)).slice(keep)) {
    await rm(path.join(options.backupDir, old), { force: true });
    removed.push(old);
  }
  return { file: final, removed };
}
