import { sql } from 'drizzle-orm';
import type { FastifyInstance, LightMyRequestResponse } from 'fastify';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '../app';
import { loadConfig } from '../config';
import { SESSION_COOKIE_NAME } from '../session-cookie';
import { LocalDiskStorage } from '../storage/storage';
import { createTestDatabase } from '../test/db';
import { makeTempDir } from '../test/files';

// SQL インジェクションの対策(要件定義書 §5。FR 横断の非機能要件)の確認。
// クエリは、すべて、パラメータ化されている(Drizzle)。攻撃の文字列が、SQL として解釈されず、文字として扱われることを、
// 入力を受け取る各所(本文・検索語・チャンネル名・絞り込み・表示名)で確かめる

const ORIGIN = 'http://localhost:5173';
const PASSWORD = 'correct-horse-battery';

/** どれも、SQL として解釈されると、データが消える・漏れる、典型的な攻撃の文字列 */
const PAYLOADS = [
  "'; DROP TABLE messages; --",
  "' OR '1'='1",
  "\\'; DELETE FROM users; --",
  "'); UPDATE users SET username='x'; --",
  '" OR ""="',
  "' UNION SELECT password_hash FROM users --",
];

let testDb: Awaited<ReturnType<typeof createTestDatabase>>;
let temp: Awaited<ReturnType<typeof makeTempDir>>;
let storage: LocalDiskStorage;
const apps: FastifyInstance[] = [];
let counter = 0;

beforeAll(async () => {
  testDb = await createTestDatabase();
  temp = await makeTempDir();
  storage = new LocalDiskStorage(temp.dir);
});

afterAll(async () => {
  await testDb.close();
  await temp.close();
});

afterEach(async () => {
  await Promise.all(apps.splice(0).map((app) => app.close()));
});

function makeApp() {
  const config = loadConfig({ ALLOWED_ORIGIN: ORIGIN });
  const app = buildApp({ config, db: testDb.db, storage, logger: false });
  apps.push(app);
  return app;
}

interface TestUser {
  username: string;
  token: string;
  id: string;
}

async function createUser(app: FastifyInstance): Promise<TestUser> {
  counter += 1;
  const username = `sqli_user_${counter}`;
  const res = await app.inject({
    method: 'POST',
    url: '/api/auth/register',
    headers: { origin: ORIGIN },
    payload: { username, password: PASSWORD },
    remoteAddress: `10.220.${Math.floor(counter / 250)}.${counter % 250}`,
  });
  expect(res.statusCode).toBe(201);
  const token = res.cookies.find((c) => c.name === SESSION_COOKIE_NAME)!.value;
  return { username, token, id: res.json().user.id as string };
}

function send(
  app: FastifyInstance,
  method: 'GET' | 'POST' | 'PATCH' | 'PUT',
  user: TestUser | undefined,
  url: string,
  payload?: unknown,
): Promise<LightMyRequestResponse> {
  return app.inject({
    method,
    url,
    headers: { origin: ORIGIN },
    cookies: user ? { [SESSION_COOKIE_NAME]: user.token } : {},
    ...(payload === undefined ? {} : { payload: payload as object }),
  });
}

/** テーブルの行数(攻撃で、消えていないことの確認) */
async function rowCounts() {
  const rows = await testDb.db.execute<{ users: number; messages: number; channels: number }>(sql`
    SELECT (SELECT count(*)::int FROM users) AS users,
           (SELECT count(*)::int FROM messages) AS messages,
           (SELECT count(*)::int FROM channels) AS channels
  `);
  return rows[0]!;
}

async function setup() {
  const app = makeApp();
  const owner = await createUser(app);
  const friend = await createUser(app);
  const wsRes = await send(app, 'POST', owner, '/api/workspaces', { name: 'A' });
  const ws = wsRes.json().id as string;
  const general = (
    (await send(app, 'GET', owner, `/api/workspaces/${ws}/channels`)).json() as Array<{
      id: string;
      isDefault: boolean;
    }>
  ).find((c) => c.isDefault)!.id;
  return { app, owner, friend, ws, general };
}

describe('SQL インジェクション(攻撃の文字列は、文字として扱われる)', () => {
  it('メッセージの本文: そのまま保存され、そのまま返り、検索でも、文字どおりにヒットする(テーブルは、無事)', async () => {
    const { app, owner, ws, general } = await setup();
    const before = await rowCounts();
    for (const payload of PAYLOADS) {
      const res = await send(app, 'POST', owner, `/api/channels/${general}/messages`, {
        body: payload,
      });
      expect(res.statusCode, payload).toBe(201);
      expect(res.json().body).toBe(payload);
    }
    const list = await send(app, 'GET', owner, `/api/channels/${general}/messages`);
    expect((list.json().messages as Array<{ body: string }>).map((m) => m.body).sort()).toEqual(
      [...PAYLOADS].sort(),
    );
    // 検索語が、攻撃の文字列そのもの: その本文だけにヒットする(全件にヒットしない)
    for (const payload of PAYLOADS) {
      const res = await send(
        app,
        'GET',
        owner,
        `/api/workspaces/${ws}/search?q=${encodeURIComponent(payload)}`,
      );
      expect(res.statusCode, payload).toBe(200);
      const hits = (res.json().results as Array<{ body: string }>).map((r) => r.body);
      expect(hits, payload).toEqual([payload]);
    }
    const after = await rowCounts();
    expect(after.users).toBe(before.users);
    expect(after.messages).toBe(before.messages + PAYLOADS.length);
    expect(after.channels).toBe(before.channels);
  });

  it('チャンネル名・ワークスペース名・表示名・ステータス: そのまま保存される。ほかの行は、変わらない', async () => {
    const { app, owner, friend, ws } = await setup();
    const before = await rowCounts();
    const payload = PAYLOADS[0]!;
    const channelRes = await send(app, 'POST', owner, `/api/workspaces/${ws}/channels`, {
      name: payload,
      type: 'public',
    });
    expect(channelRes.statusCode, channelRes.body).toBe(201);
    expect(channelRes.json().name).toBe(payload);
    const wsRes = await send(app, 'POST', owner, '/api/workspaces', { name: payload });
    expect(wsRes.statusCode).toBe(201);
    expect(wsRes.json().name).toBe(payload);
    const profile = await send(app, 'PATCH', owner, '/api/me', {
      displayName: payload,
      statusText: payload,
    });
    expect(profile.statusCode, profile.body).toBe(200);
    expect(profile.json().displayName).toBe(payload);
    // ほかのユーザーの行は、変わらない
    const other = await send(app, 'GET', friend, '/api/me');
    expect(other.json().username).toBe(friend.username);
    const after = await rowCounts();
    expect(after.users).toBe(before.users);
    // 増えるのは、作ったチャンネルと、新しいワークスペースの general の 2 つだけ
    expect(after.channels).toBe(before.channels + 2);
  });

  it('ユーザー名・パスワード(ログイン・登録・再設定): 攻撃の文字列では、ログインできず、500 にならない。ユーザーは、消えない', async () => {
    const { app, owner } = await setup();
    const before = await rowCounts();
    let i = 0;
    for (const payload of PAYLOADS) {
      i += 1;
      const remoteAddress = `10.221.0.${i}`;
      for (const url of ['/api/auth/login', '/api/auth/register']) {
        const res = await app.inject({
          method: 'POST',
          url,
          headers: { origin: ORIGIN },
          payload: { username: payload, password: payload },
          remoteAddress,
        });
        expect([400, 401], `${url} ${payload}`).toContain(res.statusCode);
      }
      const recover = await app.inject({
        method: 'POST',
        url: '/api/auth/recover',
        headers: { origin: ORIGIN },
        payload: { username: payload, recoveryCode: payload, newPassword: PASSWORD },
        remoteAddress,
      });
      expect([400, 401], `recover ${payload}`).toContain(recover.statusCode);
    }
    expect((await rowCounts()).users).toBe(before.users);
    // パスワードに攻撃の文字列を入れても、ほかの人の名前で、ログインできない(OR 条件が、効かない)
    const login = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      headers: { origin: ORIGIN },
      payload: { username: owner.username, password: "' OR '1'='1" },
      remoteAddress: '10.221.1.1',
    });
    expect(login.statusCode).toBe(401);
  });

  it('絞り込み(参加者の q・DM の相手・メンション)・並びを決める値: 攻撃の文字列は、文字として扱われ、500 にならない', async () => {
    const { app, owner, friend, ws, general } = await setup();
    for (const payload of PAYLOADS) {
      const members = await send(
        app,
        'GET',
        owner,
        `/api/channels/${general}/members?q=${encodeURIComponent(payload)}`,
      );
      expect(members.statusCode, payload).toBe(200);
      expect(members.json().members ?? members.json(), payload).toEqual([]);
      // 形式の違う ID・cursor は、400 または 404(SQL まで届かない)
      for (const url of [
        `/api/channels/${encodeURIComponent(payload)}/messages`,
        `/api/channels/${general}/messages?cursor=${encodeURIComponent(payload)}`,
        `/api/workspaces/${encodeURIComponent(payload)}/channels`,
        `/api/workspaces/${ws}/search?q=ab&cursor=${encodeURIComponent(payload)}`,
      ]) {
        const res = await send(app, 'GET', owner, url);
        expect([400, 404], `${url}`).toContain(res.statusCode);
      }
      const dm = await send(app, 'POST', owner, `/api/workspaces/${ws}/dms`, { userId: payload });
      expect(dm.statusCode, payload).toBe(400);
    }
    // 友人のアカウントは、そのまま
    expect((await send(app, 'GET', friend, '/api/me')).statusCode).toBe(200);
  });

  it('メンション: 攻撃の文字列は、ユーザー名の形式(半角英数字とアンダースコア)に当たらず、何も登録されない', async () => {
    const { app, owner, general } = await setup();
    const res = await send(app, 'POST', owner, `/api/channels/${general}/messages`, {
      body: `@${PAYLOADS[1]!} @x'; DROP TABLE users; --`,
    });
    expect(res.statusCode).toBe(201);
    expect(res.json().mentions).toEqual([]);
    expect((await rowCounts()).users).toBeGreaterThanOrEqual(2);
  });
});
