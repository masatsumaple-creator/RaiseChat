import { eq } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import type { AddressInfo } from 'node:net';
import { io as connectIo, type Socket as ClientSocket } from 'socket.io-client';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

// ハッシュの検証が、ユーザーの有無によらず、1 回だけ行われることを確かめるため、呼び出しを数える
vi.mock('../auth/password', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../auth/password')>();
  return {
    ...actual,
    verifySecret: vi.fn(actual.verifySecret),
    verifyAgainstDummy: vi.fn(actual.verifyAgainstDummy),
  };
});

import { buildApp } from '../app';
import { hashSecret, verifyAgainstDummy, verifySecret } from '../auth/password';
import { normalizeRecoveryCode } from '../auth/tokens';
import { loadConfig } from '../config';
import { sessions, users } from '../db/schema';
import { SESSION_COOKIE_NAME } from '../session-cookie';
import { createTestDatabase } from '../test/db';

const ORIGIN = 'http://localhost:5173';
const PASSWORD = 'correct-horse-battery';
const NEW_PASSWORD = 'brand-new-password-1';
const INVALID = {
  code: 'invalid_recovery',
  message: 'ユーザー名またはリカバリーコードが正しくありません。',
};

let testDb: Awaited<ReturnType<typeof createTestDatabase>>;
const apps: FastifyInstance[] = [];
const sockets: ClientSocket[] = [];
let counter = 0;

beforeAll(async () => {
  testDb = await createTestDatabase();
});
afterAll(async () => {
  await testDb.close();
});
beforeEach(() => {
  vi.mocked(verifySecret).mockClear();
  vi.mocked(verifyAgainstDummy).mockClear();
});
afterEach(async () => {
  for (const s of sockets.splice(0)) s.disconnect();
  await Promise.all(apps.splice(0).map((app) => app.close()));
});

function makeApp(options: { logStream?: { write(message: string): void } } = {}) {
  const config = loadConfig({ ALLOWED_ORIGIN: ORIGIN });
  const app = buildApp({
    config,
    db: testDb.db,
    ...(options.logStream ? { logger: true, logStream: options.logStream } : { logger: false }),
  });
  apps.push(app);
  return app;
}

function uniqueName(prefix = 'rec') {
  counter += 1;
  return `${prefix}_${counter}`;
}

function post(
  app: FastifyInstance,
  url: string,
  body: unknown,
  options: { origin?: string | null; remoteAddress?: string; token?: string } = {},
) {
  const origin = options.origin === undefined ? ORIGIN : options.origin;
  return app.inject({
    method: 'POST',
    url,
    headers: origin === null ? {} : { origin },
    payload: body as object,
    remoteAddress: options.remoteAddress,
    cookies: options.token ? { [SESSION_COOKIE_NAME]: options.token } : {},
  });
}

const recover = (
  app: FastifyInstance,
  username: string,
  recoveryCode: string,
  newPassword = NEW_PASSWORD,
  options?: Parameters<typeof post>[3],
) => post(app, '/api/auth/recover', { username, recoveryCode, newPassword }, options);

const login = (app: FastifyInstance, username: string, password: string, ip?: string) =>
  post(app, '/api/auth/login', { username, password }, { remoteAddress: ip });

interface TestUser {
  username: string;
  token: string;
  recoveryCode: string;
  id: string;
}

/** ユーザーを登録する(別の IP から、登録のレート制限を避けて) */
async function createUser(app: FastifyInstance, username = uniqueName()): Promise<TestUser> {
  const res = await post(
    app,
    '/api/auth/register',
    { username, password: PASSWORD },
    { remoteAddress: `10.201.${Math.floor(counter / 250)}.${counter % 250}` },
  );
  expect(res.statusCode).toBe(201);
  return {
    username,
    token: res.cookies.find((c) => c.name === SESSION_COOKIE_NAME)!.value,
    recoveryCode: res.json().recoveryCode as string,
    id: res.json().user.id as string,
  };
}

const me = (app: FastifyInstance, token: string) =>
  app.inject({ method: 'GET', url: '/api/me', cookies: { [SESSION_COOKIE_NAME]: token } });

describe('POST /api/auth/recover(FR-005)', () => {
  it('正しいコードで再設定でき、新しいパスワードでログインでき、古いパスワードでは、ログインできない', async () => {
    const app = makeApp();
    const u = await createUser(app);
    const res = await recover(app, u.username, u.recoveryCode);
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json().recoveryCode).toMatch(/^([0-9A-Z]{4}-){6}[0-9A-Z]{4}$/);
    expect(res.headers['cache-control']).toBe('no-store');
    expect((await login(app, u.username, NEW_PASSWORD)).statusCode).toBe(200);
    expect((await login(app, u.username, PASSWORD)).statusCode).toBe(401);
  });

  it('コードは、前後の空白・ハイフンの有無・大文字小文字・読み間違えやすい文字を、正規化して照合する。ユーザー名は、大文字小文字を区別しない', async () => {
    const app = makeApp();
    const u = await createUser(app);
    const sloppy = ` ${u.recoveryCode.replaceAll('-', ' ').toLowerCase()} `;
    expect((await recover(app, u.username.toUpperCase(), sloppy)).statusCode).toBe(200);
  });

  it('O は 0、I・L は 1 として、読み替えて照合する(読み間違えやすい文字)', async () => {
    const app = makeApp();
    const u = await createUser(app);
    // 既知のコードを設定する(0 と 1 を含む)
    await testDb.db
      .update(users)
      .set({
        recoveryCodeHash: await hashSecret(
          normalizeRecoveryCode('0000-1111-ABCD-EFGH-JKMN-PQRS-TVWX'),
        ),
      })
      .where(eq(users.id, u.id));
    const res = await recover(app, u.username, 'OOOO-IlIl-abcd-efgh-jkmn-pqrs-tvwx');
    expect(res.statusCode, res.body).toBe(200);
  });

  it('新しいリカバリーコードが返り、古いコードは、再設定のあと使えない。新しいコードでは、もう一度、再設定できる', async () => {
    const app = makeApp();
    const u = await createUser(app);
    const first = await recover(app, u.username, u.recoveryCode);
    const newCode = first.json().recoveryCode as string;
    expect(newCode).not.toBe(u.recoveryCode);
    const old = await recover(app, u.username, u.recoveryCode, 'another-password-2');
    expect(old.statusCode).toBe(401);
    expect(old.json()).toEqual(INVALID);
    const second = await recover(app, u.username, newCode, 'another-password-2');
    expect(second.statusCode, second.body).toBe(200);
    expect((await login(app, u.username, 'another-password-2')).statusCode).toBe(200);
    expect((await login(app, u.username, NEW_PASSWORD)).statusCode).toBe(401);
  });

  it('全セッション(複数の端末)が失効し、再設定の要求の Cookie も、消される', async () => {
    const app = makeApp();
    const u = await createUser(app);
    const second = (await login(app, u.username, PASSWORD)).cookies.find(
      (c) => c.name === SESSION_COOKIE_NAME,
    )!.value;
    expect((await me(app, u.token)).statusCode).toBe(200);
    expect((await me(app, second)).statusCode).toBe(200);

    const res = await recover(app, u.username, u.recoveryCode, NEW_PASSWORD, { token: u.token });
    expect(res.statusCode).toBe(200);
    expect((await me(app, u.token)).statusCode).toBe(401);
    expect((await me(app, second)).statusCode).toBe(401);
    expect(await testDb.db.select().from(sessions).where(eq(sessions.userId, u.id))).toEqual([]);
    const cleared = res.cookies.find((c) => c.name === SESSION_COOKIE_NAME);
    expect(cleared?.value).toBe('');
  });

  it('他のユーザーのセッション・コード・パスワードは、変わらない', async () => {
    const app = makeApp();
    const a = await createUser(app);
    const b = await createUser(app);
    await recover(app, a.username, a.recoveryCode);
    expect((await me(app, b.token)).statusCode).toBe(200);
    expect((await login(app, b.username, PASSWORD)).statusCode).toBe(200);
    // b のコードは、そのまま使える
    expect(
      (await recover(app, b.username, b.recoveryCode, NEW_PASSWORD, { remoteAddress: '10.9.9.2' }))
        .statusCode,
    ).toBe(200);
  });

  it('Origin がないと 403(CSRF 対策)。何も変更されない', async () => {
    const app = makeApp();
    const u = await createUser(app);
    const res = await recover(app, u.username, u.recoveryCode, NEW_PASSWORD, { origin: null });
    expect(res.statusCode).toBe(403);
    expect((await login(app, u.username, PASSWORD)).statusCode).toBe(200);
  });
});

describe('誤ったコード・存在しないユーザー(FR-005。ユーザー名の有無を、知らせない)', () => {
  it('誤ったコードと、存在しないユーザー名は、まったく同じ応答(ステータス・本文)', async () => {
    const app = makeApp();
    const u = await createUser(app);
    const wrongCode = await recover(app, u.username, 'AAAA-BBBB-CCCC-DDDD-EEEE-FFFF-GGGG');
    const ghost = await recover(app, uniqueName('ghost'), u.recoveryCode);
    expect(wrongCode.statusCode).toBe(401);
    expect(ghost.statusCode).toBe(401);
    expect(wrongCode.json()).toEqual(INVALID);
    expect(ghost.json()).toEqual(INVALID);
    // 失敗では、何も変わらない
    expect((await login(app, u.username, PASSWORD)).statusCode).toBe(200);
  });

  it('ハッシュの検証は、ユーザーの有無によらず、1 回だけ行われる(処理時間で、ユーザーの有無が分からない)', async () => {
    const app = makeApp();
    const u = await createUser(app);
    vi.mocked(verifySecret).mockClear();
    await recover(app, u.username, 'AAAA-BBBB-CCCC-DDDD-EEEE-FFFF-GGGG');
    expect(verifySecret).toHaveBeenCalledTimes(1);
    expect(verifyAgainstDummy).not.toHaveBeenCalled();
    vi.mocked(verifySecret).mockClear();
    await recover(app, uniqueName('ghost'), 'AAAA-BBBB-CCCC-DDDD-EEEE-FFFF-GGGG');
    expect(verifyAgainstDummy).toHaveBeenCalledTimes(1);
    expect(verifySecret).not.toHaveBeenCalled();
  });

  it('存在しないユーザーへの試行も、実際に時間がかかる(ダミーの検証が、省かれていない)', async () => {
    const app = makeApp();
    const u = await createUser(app);
    await recover(app, uniqueName('warm'), 'X'); // ダミーのハッシュを、先に作っておく
    const time = async (name: string, ip: string) => {
      const start = performance.now();
      await recover(app, name, 'AAAA-BBBB-CCCC-DDDD-EEEE-FFFF-GGGG', NEW_PASSWORD, {
        remoteAddress: ip,
      });
      return performance.now() - start;
    };
    const known = await time(u.username, '10.77.1.1');
    const unknown = await time(uniqueName('ghost'), '10.77.1.2');
    expect(unknown).toBeGreaterThan(known / 5);
  });
});

describe('新しいパスワードの検証(コードは、消費されない)', () => {
  it('短い・長すぎる・空・欠けている・余計な型は 400。コードは消費されず、正しいパスワードで、同じコードを、再試行できる', async () => {
    const app = makeApp();
    const u = await createUser(app);
    for (const body of [
      { username: u.username, recoveryCode: u.recoveryCode, newPassword: 'short' },
      { username: u.username, recoveryCode: u.recoveryCode, newPassword: 'x'.repeat(129) },
      { username: u.username, recoveryCode: u.recoveryCode, newPassword: '' },
      { username: u.username, recoveryCode: u.recoveryCode },
      { username: u.username, newPassword: NEW_PASSWORD },
      { recoveryCode: u.recoveryCode, newPassword: NEW_PASSWORD },
      { username: u.username, recoveryCode: u.recoveryCode, newPassword: 12345678 },
      {},
    ]) {
      const res = await post(app, '/api/auth/recover', body);
      expect(res.statusCode, JSON.stringify(body)).toBe(400);
    }
    // コードは、まだ使える
    expect((await recover(app, u.username, u.recoveryCode)).statusCode).toBe(200);
  });

  it('8 文字ちょうど・128 文字ちょうどは通る(登録と同じ基準)', async () => {
    const app = makeApp();
    const u = await createUser(app);
    const r1 = await recover(app, u.username, u.recoveryCode, '12345678');
    expect(r1.statusCode).toBe(200);
    const r2 = await recover(app, u.username, r1.json().recoveryCode, 'p'.repeat(128), {
      remoteAddress: '10.9.9.3',
    });
    expect(r2.statusCode).toBe(200);
    expect((await login(app, u.username, 'p'.repeat(128))).statusCode).toBe(200);
  });
});

describe('レート制限(FR-005。設計書 §4.1)', () => {
  const wrong = 'AAAA-BBBB-CCCC-DDDD-EEEE-FFFF-GGGG';

  it('同じ接続元とユーザー名の組で、5 回失敗すると、6 回目は 429(正しいコードでも)。Retry-After つき', async () => {
    const app = makeApp();
    const u = await createUser(app);
    for (let i = 0; i < 5; i++) {
      expect((await recover(app, u.username, wrong)).statusCode).toBe(401);
    }
    const blocked = await recover(app, u.username, u.recoveryCode);
    expect(blocked.statusCode).toBe(429);
    expect(blocked.json().code).toBe('rate_limited');
    expect(Number(blocked.headers['retry-after'])).toBeGreaterThan(0);
    // 制限されたあとは、パスワードは、変わっていない
    expect((await login(app, u.username, PASSWORD)).statusCode).toBe(200);
  });

  it('制限は、組ごと: 別の接続元からは、同じユーザー名でも、再設定できる(第三者に、対象をロックされない)。別のユーザー名も、影響しない', async () => {
    const app = makeApp();
    const u = await createUser(app);
    const other = await createUser(app);
    for (let i = 0; i < 6; i++) await recover(app, u.username, wrong);
    // 同じユーザー名で、別の IP: 通る
    const elsewhere = await recover(app, u.username, u.recoveryCode, NEW_PASSWORD, {
      remoteAddress: '10.88.0.1',
    });
    expect(elsewhere.statusCode, elsewhere.body).toBe(200);
    // 同じ IP で、別のユーザー名: 通る
    expect((await recover(app, other.username, other.recoveryCode)).statusCode).toBe(200);
  });

  it('成功すると、その組の失敗の回数は、数え直しになる。ユーザー名の大文字小文字を変えても、同じ組として数える', async () => {
    const app = makeApp();
    const u = await createUser(app);
    for (let i = 0; i < 4; i++) await recover(app, u.username, wrong);
    const ok = await recover(app, u.username, u.recoveryCode);
    expect(ok.statusCode).toBe(200);
    for (let i = 0; i < 4; i++) {
      expect((await recover(app, u.username, wrong)).statusCode).toBe(401);
    }
    // 大文字にしても、同じ組(5 回目で、上限)
    expect((await recover(app, u.username.toUpperCase(), wrong)).statusCode).toBe(401);
    expect((await recover(app, u.username.toLowerCase(), ok.json().recoveryCode)).statusCode).toBe(
      429,
    );
  });

  it('同じ接続元からは、ユーザー名を変えても、15 分に 30 回まで(31 回目は 429)', async () => {
    const app = makeApp();
    for (let i = 0; i < 30; i++) {
      expect((await recover(app, uniqueName('ghost'), wrong)).statusCode).toBe(401);
    }
    expect((await recover(app, uniqueName('ghost'), wrong)).statusCode).toBe(429);
    // 別の接続元は、影響を受けない
    expect(
      (await recover(app, uniqueName('ghost'), wrong, NEW_PASSWORD, { remoteAddress: '10.89.0.1' }))
        .statusCode,
    ).toBe(401);
  });

  it('同時に送られた推測も、上限を超えて評価されない(5 回だけ評価され、残りは 429)', async () => {
    const app = makeApp();
    const u = await createUser(app);
    vi.mocked(verifySecret).mockClear();
    const results = await Promise.all(
      Array.from({ length: 12 }, () => recover(app, u.username, wrong)),
    );
    expect(results.filter((r) => r.statusCode === 401)).toHaveLength(5);
    expect(results.filter((r) => r.statusCode === 429)).toHaveLength(7);
    expect(verifySecret).toHaveBeenCalledTimes(5);
  });
});

describe('競合: 同じコードでの、2 回の再設定', () => {
  it('同時に、同じコードで 2 回再設定しても、片方だけが成功する(順序を固定して、確実に再現)', async () => {
    const app = makeApp();
    const u = await createUser(app);
    const [before] = await testDb.db.select().from(users).where(eq(users.id, u.id));

    // 別の接続で、ユーザーの行をロックしておく。再設定の要求は、コードを確かめたあと、更新で、ここで待つ
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    let locked!: () => void;
    const inFlight = new Promise<void>((resolve) => (locked = resolve));
    const other = testDb.db.transaction(async (tx) => {
      await tx.select().from(users).where(eq(users.id, u.id)).for('update');
      locked();
      await gate;
      // 先に着いた、もう 1 つの再設定が、コミットしたことにする(コードのハッシュが、変わる)
      await tx
        .update(users)
        .set({ recoveryCodeHash: 'changed-by-the-other-request', passwordHash: 'changed' })
        .where(eq(users.id, u.id));
    });
    await inFlight;
    const pending = recover(app, u.username, u.recoveryCode);
    await new Promise((resolve) => setTimeout(resolve, 600));
    release();
    await other;
    const res = await pending;
    // コードは、確かめたとき(古いハッシュ)には、正しかったが、更新の時点では、もう古い: 失敗する
    expect(res.statusCode).toBe(401);
    expect(res.json()).toEqual(INVALID);
    const [after] = await testDb.db.select().from(users).where(eq(users.id, u.id));
    expect(after!.recoveryCodeHash).toBe('changed-by-the-other-request');
    expect(after!.passwordHash).toBe('changed');
    expect(before!.recoveryCodeHash).not.toBe(after!.recoveryCodeHash);
    // セッションも、消されていない(失敗した再設定は、何も変えない)
    expect(await testDb.db.select().from(sessions).where(eq(sessions.userId, u.id))).not.toEqual(
      [],
    );
  });

  it('本物の同時の 2 回でも、成功は、多くても 1 回', async () => {
    const app = makeApp();
    const u = await createUser(app);
    const [a, b] = await Promise.all([
      recover(app, u.username, u.recoveryCode, 'first-password-1'),
      recover(app, u.username, u.recoveryCode, 'second-password-2'),
    ]);
    const statuses = [a.statusCode, b.statusCode].sort();
    expect(statuses).toEqual([200, 401]);
    const winner = a.statusCode === 200 ? 'first-password-1' : 'second-password-2';
    expect((await login(app, u.username, winner)).statusCode).toBe(200);
  });
});

describe('WebSocket の切断(設計書 §6.3)', () => {
  it('再設定すると、そのユーザーの全ソケットが切断され、他のユーザーのソケットは、つながったまま', async () => {
    const config = loadConfig({ ALLOWED_ORIGIN: ORIGIN });
    const app = buildApp({ config, db: testDb.db, logger: false });
    apps.push(app);
    await app.listen({ port: 0, host: '127.0.0.1' });
    const url = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`;
    const a = await createUser(app);
    const b = await createUser(app);
    const connect = (token: string) =>
      new Promise<ClientSocket>((resolve, reject) => {
        const socket = connectIo(url, {
          transports: ['websocket'],
          extraHeaders: { origin: ORIGIN, cookie: `${SESSION_COOKIE_NAME}=${token}` },
          reconnection: false,
          forceNew: true,
        });
        sockets.push(socket);
        socket.once('connect', () => resolve(socket));
        socket.once('connect_error', reject);
      });
    const a1 = await connect(a.token);
    const a2 = await connect(a.token);
    const b1 = await connect(b.token);

    const res = await recover(app, a.username, a.recoveryCode);
    expect(res.statusCode).toBe(200);
    await vi.waitFor(() => {
      expect(a1.connected).toBe(false);
      expect(a2.connected).toBe(false);
    });
    expect(b1.connected).toBe(true);
  });
});

describe('ログ(プライバシー。要件定義書 §5)', () => {
  it('パスワード・リカバリーコード・Cookie が、ログに出ない(成功・失敗とも)', async () => {
    const lines: string[] = [];
    const app = makeApp({ logStream: { write: (m) => void lines.push(m) } });
    const u = await createUser(app);
    const ok = await recover(app, u.username, u.recoveryCode, 'log-check-password-9', {
      token: u.token,
    });
    await recover(app, u.username, 'AAAA-BBBB-CCCC-DDDD-EEEE-FFFF-GGGG', 'log-check-password-8');
    await recover(app, u.username, u.recoveryCode, 'short');
    const log = lines.join('\n');
    expect(log.length).toBeGreaterThan(0);
    for (const secret of [
      'log-check-password-9',
      'log-check-password-8',
      PASSWORD,
      u.recoveryCode,
      ok.json().recoveryCode as string,
      u.token,
    ]) {
      expect(log, secret).not.toContain(secret);
    }
  });
});
