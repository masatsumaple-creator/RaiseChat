import { eq } from 'drizzle-orm';
import { mkdir, mkdtemp, readdir, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import postgres from 'postgres';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb } from '../db/client';
import { channelMembers, channels, memberships, messages, users, workspaces } from '../db/schema';
import { createTestDatabase } from '../test/db';
import { backupFileName, listBackups, runBackup } from './backup';
import { detectPgMode, restoreDatabase, type PgMode } from './pg-tools';

/**
 * バックアップと復元の往復(設計書 §13 T44 (3))。
 * 実際に pg_dump・pg_restore を実行して、別の DB に戻し、データが戻ることを確かめる。
 * pg_dump がなければ、docker compose の PostgreSQL のコンテナの中のツールを使う(CI は、クライアントを入れる)。
 */
let source: Awaited<ReturnType<typeof createTestDatabase>>;
let dir: string;
let mode: PgMode;

beforeAll(async () => {
  mode = await detectPgMode();
  source = await createTestDatabase();
  dir = await mkdtemp(path.join(os.tmpdir(), 'raisechat-backup-'));
}, 60_000);
afterAll(async () => {
  await source.close();
  await rm(dir, { recursive: true, force: true });
});

/** 空の DB を作る(復元先)。戻り値の close で、削除する */
async function createEmptyDatabase() {
  const base = new URL(source.url);
  const name = `raisechat_restore_${Math.random().toString(16).slice(2, 10)}`;
  const admin = new URL(base);
  admin.pathname = '/postgres';
  const sql = postgres(admin.toString(), { max: 1 });
  await sql.unsafe(`CREATE DATABASE "${name}"`);
  const url = new URL(base);
  url.pathname = `/${name}`;
  return {
    url: url.toString(),
    async close() {
      await sql.unsafe(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
      await sql.end();
    },
  };
}

describe('バックアップと復元の往復', () => {
  it('バックアップを取り、別の DB に復元すると、データが戻る(日本語・絵文字・改行・NULL・外部キーを含む)', async () => {
    // --- 元の DB に、データを入れる ---
    const [owner] = await source.db
      .insert(users)
      .values({
        username: 'backup_owner',
        displayName: 'オーナー 🎉',
        passwordHash: '$argon2id$dummy-hash',
        recoveryCodeHash: '$argon2id$dummy-recovery',
      })
      .returning();
    // workspaces と、オーナーの membership は、相互に参照する(外部キーの検査は、コミットまで遅れる)
    const workspace = await source.db.transaction(async (tx) => {
      const [created] = await tx
        .insert(workspaces)
        .values({ name: 'バックアップの部屋', ownerId: owner!.id })
        .returning();
      await tx
        .insert(memberships)
        .values({ workspaceId: created!.id, userId: owner!.id, role: 'owner' });
      return created!;
    });
    const [channel] = await source.db
      .insert(channels)
      .values({
        workspaceId: workspace.id,
        type: 'public',
        name: 'general',
        isDefault: true,
        createdBy: owner!.id,
      })
      .returning();
    await source.db
      .insert(channelMembers)
      .values({ channelId: channel!.id, userId: owner!.id, muted: true });
    const body = '日本語の本文 🚀\n2 行目 "引用" \'単引用符\' \\ バックスラッシュ';
    const [message] = await source.db
      .insert(messages)
      .values({ channelId: channel!.id, userId: owner!.id, body })
      .returning();

    // --- バックアップ ---
    const { file } = await runBackup({
      databaseUrl: source.url,
      backupDir: dir,
      mode,
      now: new Date('2026-03-04T05:06:07Z'),
    });
    expect(path.basename(file)).toBe('raisechat-20260304-050607.dump');
    expect((await stat(file)).size).toBeGreaterThan(1000);

    // --- 別の(空の)DB に復元 ---
    const target = await createEmptyDatabase();
    const { db, client } = createDb(target.url);
    try {
      await restoreDatabase(target.url, file, mode);

      const [restoredUser] = await db.select().from(users).where(eq(users.id, owner!.id));
      expect(restoredUser).toMatchObject({
        username: 'backup_owner',
        displayName: 'オーナー 🎉',
        passwordHash: '$argon2id$dummy-hash',
        recoveryCodeHash: '$argon2id$dummy-recovery',
        avatarKey: null,
      });
      expect((await db.select().from(workspaces)).map((w) => w.name)).toEqual([
        'バックアップの部屋',
      ]);
      expect(await db.select().from(memberships)).toHaveLength(1);
      expect(await db.select().from(channelMembers)).toMatchObject([{ muted: true }]);
      const restoredMessages = await db.select().from(messages);
      expect(restoredMessages).toHaveLength(1);
      expect(restoredMessages[0]).toMatchObject({ id: message!.id, body });
      expect(restoredMessages[0]!.createdAt.getTime()).toBe(message!.createdAt.getTime());

      // 連番(メッセージの ID)も、続きから採番される(復元後の投稿で、ID が重ならない)
      const [next] = await db
        .insert(messages)
        .values({ channelId: channel!.id, userId: owner!.id, body: '復元後の投稿' })
        .returning();
      expect(next!.id).toBeGreaterThan(message!.id);

      // 外部キー・一意制約も、戻っている(壊れたデータを、受け付けない)
      await expect(
        db.insert(messages).values({
          channelId: '00000000-0000-4000-8000-000000000000',
          userId: owner!.id,
          body: 'x',
        }),
      ).rejects.toThrow();
      await expect(
        db.insert(users).values({
          username: 'backup_owner',
          displayName: 'x',
          passwordHash: 'x',
          recoveryCodeHash: 'x',
        }),
      ).rejects.toThrow();
    } finally {
      await client.end();
      await target.close();
    }
  }, 120_000);

  it('復元しても、バックアップの後の変更は、戻らない(元の DB は、そのまま)', async () => {
    const before = await source.db.select().from(users);
    const { file } = await runBackup({
      databaseUrl: source.url,
      backupDir: dir,
      mode,
      now: new Date('2026-03-05T00:00:00Z'),
    });
    await source.db.insert(users).values({
      username: 'after_backup',
      displayName: 'あとから',
      passwordHash: 'x',
      recoveryCodeHash: 'x',
    });
    const target = await createEmptyDatabase();
    const { db, client } = createDb(target.url);
    try {
      await restoreDatabase(target.url, file, mode);
      const restored = await db.select().from(users);
      expect(restored.map((u) => u.username).sort()).toEqual(before.map((u) => u.username).sort());
      expect(restored.map((u) => u.username)).not.toContain('after_backup');
    } finally {
      await client.end();
      await target.close();
    }
  }, 120_000);

  it('すでにデータがある DB には、--clean で、上書きして戻せる。clean なしは、失敗する(誤って、混ぜない)', async () => {
    const { file } = await runBackup({
      databaseUrl: source.url,
      backupDir: dir,
      mode,
      now: new Date('2026-03-06T00:00:00Z'),
    });
    const target = await createEmptyDatabase();
    const { db, client } = createDb(target.url);
    try {
      await restoreDatabase(target.url, file, mode);
      await db.insert(users).values({
        username: 'only_in_target',
        displayName: 'x',
        passwordHash: 'x',
        recoveryCodeHash: 'x',
      });
      await expect(restoreDatabase(target.url, file, mode)).rejects.toThrow();
      await restoreDatabase(target.url, file, mode, { clean: true });
      expect((await db.select().from(users)).map((u) => u.username)).not.toContain(
        'only_in_target',
      );
    } finally {
      await client.end();
      await target.close();
    }
  }, 120_000);

  it('壊れたバックアップからは、復元に失敗する(成功にしない)', async () => {
    const broken = path.join(dir, 'raisechat-20200101-000000.dump');
    await writeFile(broken, 'これは、バックアップではありません');
    const target = await createEmptyDatabase();
    try {
      await expect(restoreDatabase(target.url, broken, mode)).rejects.toThrow();
    } finally {
      await target.close();
    }
  }, 60_000);
});

describe('ツールの選び方', () => {
  it('PG_BIN_DIR が指定されて、使えないときは、別のものに切り替えず、エラー(別のバージョンのダンプを取らない)', async () => {
    await expect(detectPgMode({ PG_BIN_DIR: path.join(dir, 'no-such-bin') })).rejects.toThrow();
  });

  it('PG_DOCKER_CONTAINER が指定されたら、それを使う', async () => {
    expect(await detectPgMode({ PG_DOCKER_CONTAINER: 'my-postgres' })).toEqual({
      kind: 'docker',
      container: 'my-postgres',
    });
  });
});

describe('世代の管理', () => {
  it('ファイル名は、UTC の日時。名前の順が、新しい順', () => {
    expect(backupFileName(new Date('2026-12-31T23:59:59Z'))).toBe('raisechat-20261231-235959.dump');
    expect(backupFileName(new Date('2026-01-02T03:04:05Z'))).toBe('raisechat-20260102-030405.dump');
  });

  it('keep 個だけ残し、古い世代を消す。ほかのファイルには、触れない', async () => {
    const own = await mkdtemp(path.join(os.tmpdir(), 'raisechat-rotate-'));
    try {
      await writeFile(path.join(own, 'notes.txt'), 'バックアップではない');
      const removedAll: string[] = [];
      for (let day = 1; day <= 5; day += 1) {
        const { removed } = await runBackup({
          databaseUrl: source.url,
          backupDir: own,
          keep: 3,
          mode,
          now: new Date(Date.UTC(2026, 0, day, 12)),
        });
        removedAll.push(...removed);
      }
      expect(await listBackups(own)).toEqual([
        'raisechat-20260105-120000.dump',
        'raisechat-20260104-120000.dump',
        'raisechat-20260103-120000.dump',
      ]);
      expect(removedAll).toEqual([
        'raisechat-20260101-120000.dump',
        'raisechat-20260102-120000.dump',
      ]);
      expect((await readdir(own)).sort()).toContain('notes.txt');
    } finally {
      await rm(own, { recursive: true, force: true });
    }
  }, 120_000);

  it('失敗したときは、壊れたファイルを残さず、前のバックアップも消さない', async () => {
    const own = await mkdtemp(path.join(os.tmpdir(), 'raisechat-fail-'));
    try {
      await mkdir(own, { recursive: true });
      const good = await runBackup({
        databaseUrl: source.url,
        backupDir: own,
        mode,
        now: new Date('2026-02-01T00:00:00Z'),
      });
      const missing = new URL(source.url);
      missing.pathname = '/raisechat_no_such_database';
      await expect(
        runBackup({
          databaseUrl: missing.toString(),
          backupDir: own,
          keep: 1,
          mode,
          now: new Date('2026-02-02T00:00:00Z'),
        }),
      ).rejects.toThrow();
      expect(await readdir(own)).toEqual([path.basename(good.file)]);
    } finally {
      await rm(own, { recursive: true, force: true });
    }
  }, 60_000);

  it('keep が不正なら、何もしない', async () => {
    await expect(
      runBackup({ databaseUrl: source.url, backupDir: dir, keep: 0, mode }),
    ).rejects.toThrow('keep');
  });
});
