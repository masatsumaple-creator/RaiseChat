/**
 * セキュリティの網羅テスト(T42。設計書 §4、§5、§13)。
 * ルートの一覧は、サーバーが登録した実際のルート(app.registeredRoutes)から取る。
 * このファイルの表に載っていないルートがあれば、失敗する(新しいルートを足して、ここに入れ忘れないため)。
 *
 * (1) 認証: 公開してよい 4 ルート以外は、未ログインで 401
 * (2) Origin: 状態を変える全ルートは、Origin がない・許可されていないとき、403 で、何も変更されない
 * (3) 認可(IDOR): 別のワークスペース・非参加のチャンネル・他人の DM・他人のメッセージ・他人の添付・他人のユーザー ID に
 *     差し替えると、存在を隠した 404(または、設計書 §4 が定める 403)になり、存在しない ID と見分けがつかない
 * (4) 入力: 不正な形式の ID・余分な項目・型の違い・巨大な本文・不正な JSON が、4xx になり、500 にならない
 */
import { getTableName, is } from 'drizzle-orm';
import { PgTable } from 'drizzle-orm/pg-core';
import type { FastifyInstance, LightMyRequestResponse } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '../app';
import { loadConfig } from '../config';
import * as schema from '../db/schema';
import { SESSION_COOKIE_NAME } from '../session-cookie';
import { LocalDiskStorage } from '../storage/storage';
import { createTestDatabase } from '../test/db';
import { fileOfSize, makeTempDir, multipart, PNG_HEADER } from '../test/files';

const ORIGIN = 'http://localhost:5173';
const PASSWORD = 'correct-horse-battery';
/** 被害者の持ち物に、必ず入れる印。どの応答にも、これが現れてはならない */
const SECRET = 'zzsecret';

// ---------------------------------------------------------------------------
// 期待の表(許可リストと、ルートごとの種類)
// ---------------------------------------------------------------------------

/**
 * public: 認可が「なし」のルート(§5)。招待の確認・受諾は requireUser なので、含めない。
 * user: requireUser だけ。ws / wsOwner: ワークスペースを指定(requireMember / requireOwner)。
 * channel / message / attachment: ChannelMember の行が要る(存在を隠す 404)。avatar: 同じワークスペースの active なメンバー。
 * token: 招待リンクのトークン(requireUser。無効なトークンは、理由を区別しない同じ 404)
 */
type Access =
  'public' | 'user' | 'ws' | 'wsOwner' | 'channel' | 'message' | 'attachment' | 'avatar' | 'token';

const ACCESS: Record<string, Access> = {
  'GET /health': 'public',
  'POST /api/auth/register': 'public',
  'POST /api/auth/login': 'public',
  'POST /api/auth/recover': 'public',
  'POST /api/auth/logout': 'user',
  'GET /api/me': 'user',
  'PATCH /api/me': 'user',
  'PUT /api/me/avatar': 'user',
  'GET /api/users/:userId/avatar': 'avatar',
  'GET /api/workspaces': 'user',
  'POST /api/workspaces': 'user',
  'GET /api/workspaces/:ws': 'ws',
  'GET /api/workspaces/:ws/members': 'ws',
  'POST /api/workspaces/:ws/channels': 'ws',
  'POST /api/workspaces/:ws/dms': 'ws',
  'GET /api/workspaces/:ws/channels': 'ws',
  'GET /api/workspaces/:ws/channels/admin': 'wsOwner',
  'POST /api/channels/:ch/join': 'channel',
  'PATCH /api/channels/:ch/me': 'channel',
  'POST /api/channels/:ch/leave': 'channel',
  'DELETE /api/channels/:ch': 'channel',
  'GET /api/channels/:ch/members': 'channel',
  'POST /api/channels/:ch/members': 'channel',
  'POST /api/workspaces/:ws/members/:userId/kick': 'wsOwner',
  'GET /api/workspaces/:ws/kicked': 'wsOwner',
  'DELETE /api/workspaces/:ws/kicked/:userId': 'wsOwner',
  'POST /api/channels/:ch/read': 'channel',
  'POST /api/messages/:id/thread/read': 'message',
  'GET /api/workspaces/:ws/threads': 'ws',
  'POST /api/channels/:ch/messages': 'channel',
  'GET /api/channels/:ch/messages': 'channel',
  'PATCH /api/messages/:id': 'message',
  'DELETE /api/messages/:id': 'message',
  'POST /api/messages/:id/replies': 'message',
  'GET /api/messages/:id/replies': 'message',
  'GET /api/workspaces/:ws/search': 'ws',
  'GET /api/attachments/:id': 'attachment',
  'PUT /api/messages/:id/reactions/:emoji': 'message',
  'DELETE /api/messages/:id/reactions/:emoji': 'message',
  'POST /api/workspaces/:ws/invitations': 'wsOwner',
  'GET /api/workspaces/:ws/invitations': 'wsOwner',
  'DELETE /api/workspaces/:ws/invitations/:id': 'wsOwner',
  'GET /api/invitations/:token': 'token',
  'POST /api/invitations/:token/accept': 'token',
};

const SPECS = Object.entries(ACCESS).map(([key, access]) => {
  const [method, url] = key.split(' ') as [string, string];
  return { key, method, url, access };
});
type Spec = (typeof SPECS)[number];

const PUBLIC_KEYS = [
  'GET /health',
  'POST /api/auth/login',
  'POST /api/auth/recover',
  'POST /api/auth/register',
];

/** 状態を変える(CSRF の対象になる)メソッド */
const isMutating = (s: Spec) => s.method !== 'GET';

// ---------------------------------------------------------------------------
// 世界の用意
// ---------------------------------------------------------------------------

interface Person {
  id: string;
  username: string;
  token: string;
}

/** ID の種類 → 値 */
interface Target {
  ws: string;
  ch: string;
  id: string; // 経路の :id(ルートごとに、メッセージ・添付・招待のどれか)
  msg: string;
  att: string;
  inv: string;
  userId: string;
  token: string;
  emoji: string;
}

let app: FastifyInstance;
let testDb: Awaited<ReturnType<typeof createTestDatabase>>;
let temp: Awaited<ReturnType<typeof makeTempDir>>;
let counter = 0;
let ipCounter = 0;

/** 接続元を、呼び出しごとに変える(登録・ログイン・再設定のレート制限に、当たらないため) */
function nextIp(): string {
  ipCounter += 1;
  return `10.${200 + Math.floor(ipCounter / 65025)}.${Math.floor(ipCounter / 255) % 255}.${(ipCounter % 255) + 1}`;
}

interface CallOptions {
  method: string;
  url: string;
  /** セッション Cookie の値(なければ、Cookie なし) */
  token?: string;
  /** null なら、Origin ヘッダなし。未指定なら、許可されたオリジン */
  origin?: string | null;
  payload?: string | Buffer | object;
  contentType?: string;
}

function call(o: CallOptions): Promise<LightMyRequestResponse> {
  const headers: Record<string, string> = {};
  if (o.origin !== null) headers.origin = o.origin ?? ORIGIN;
  if (o.contentType) headers['content-type'] = o.contentType;
  return app.inject({
    method: o.method as 'GET',
    url: o.url,
    headers,
    cookies: o.token === undefined ? {} : { [SESSION_COOKIE_NAME]: o.token },
    remoteAddress: nextIp(),
    ...(o.payload === undefined ? {} : { payload: o.payload as string }),
  });
}

async function createPerson(prefix = 'sec'): Promise<Person> {
  counter += 1;
  const username = `${prefix}_${counter}_${Date.now().toString(36)}`;
  const res = await call({
    method: 'POST',
    url: '/api/auth/register',
    payload: { username, password: PASSWORD },
  });
  expect(res.statusCode, res.body).toBe(201);
  return {
    id: res.json().user.id as string,
    username,
    token: res.cookies.find((c) => c.name === SESSION_COOKIE_NAME)!.value,
  };
}

const ok = async (o: CallOptions, status = 201) => {
  const res = await call(o);
  expect(res.statusCode, `${o.method} ${o.url}: ${res.body}`).toBe(status);
  return res.body === '' ? null : res.json();
};

/** 全テーブルの内容。「何も変更されない」を、機械的に確かめるために使う */
const tables = (Object.values(schema) as unknown[]).filter((v): v is PgTable => is(v, PgTable));
async function snapshot(): Promise<string> {
  const out: Record<string, string[]> = {};
  for (const table of tables) {
    const rows = await testDb.db.select().from(table);
    out[getTableName(table)] = rows.map((r) => JSON.stringify(r)).sort();
  }
  return JSON.stringify(out);
}

const RANDOM_UUID = '00000000-0000-4000-8000-00000000abcd';
const RANDOM_MSG = '987654321';
const EMOJI = encodeURIComponent('👍');

const NONEXISTENT: Target = {
  ws: RANDOM_UUID,
  ch: RANDOM_UUID,
  id: RANDOM_UUID,
  msg: RANDOM_MSG,
  att: RANDOM_UUID,
  inv: RANDOM_UUID,
  userId: RANDOM_UUID,
  token: 'x'.repeat(43),
  emoji: EMOJI,
};

// 登場人物: A=ワークスペースのオーナー(被害者)、B=メンバー(一部のチャンネルだけ参加)、C=メンバー、
// K=キックされた人、X=無関係な人(自分のワークスペースを持つ)
let A: Person, B: Person, C: Person, K: Person, X: Person;
let W1: string, W2: string;
interface Resources {
  ch: string;
  msg: string;
  att: string;
}
let pub: Resources, priv: Resources, pub2: Resources, dm: Resources;
let invActive: { id: string; token: string };
let invRevoked: { id: string; token: string };
let ids: string[] = [];

const png = () => fileOfSize(PNG_HEADER, 200);

async function postWithFile(token: string, ch: string, text: string): Promise<Resources> {
  const { payload, contentType } = multipart([
    { name: 'body', value: text },
    { name: 'files', filename: `${SECRET}-file.png`, contentType: 'image/png', data: png() },
  ]);
  const res = await call({
    method: 'POST',
    url: `/api/channels/${ch}/messages`,
    token,
    payload,
    contentType,
  });
  expect(res.statusCode, res.body).toBe(201);
  const m = res.json();
  return { ch, msg: String(m.id), att: m.attachments[0].id as string };
}

beforeAll(async () => {
  testDb = await createTestDatabase();
  temp = await makeTempDir();
  app = buildApp({
    config: loadConfig({ ALLOWED_ORIGIN: ORIGIN }),
    db: testDb.db,
    storage: new LocalDiskStorage(temp.dir),
    logger: false,
  });
  await app.ready();

  [A, B, C, K, X] = [
    await createPerson(`${SECRET}_a`),
    await createPerson(`${SECRET}_b`),
    await createPerson(`${SECRET}_c`),
    await createPerson(`${SECRET}_k`),
    await createPerson(`x`),
  ];
  W1 = (
    await ok({
      method: 'POST',
      url: '/api/workspaces',
      token: A.token,
      payload: { name: `${SECRET}-ws` },
    })
  ).id;
  W2 = (
    await ok({ method: 'POST', url: '/api/workspaces', token: X.token, payload: { name: 'x-ws' } })
  ).id;
  for (const p of [B, C, K]) {
    await testDb.db
      .insert(schema.memberships)
      .values({ workspaceId: W1, userId: p.id, role: 'member' });
  }
  const mkChannel = async (name: string, type: 'public' | 'private') =>
    (
      await ok({
        method: 'POST',
        url: `/api/workspaces/${W1}/channels`,
        token: A.token,
        payload: { name: `${SECRET}-${name}`, type },
      })
    ).id as string;
  const pubId = await mkChannel('pub', 'public');
  const privId = await mkChannel('priv', 'private');
  const pub2Id = await mkChannel('pub2', 'public');
  await ok({ method: 'POST', url: `/api/channels/${pubId}/join`, token: B.token }, 200);
  const dmId = (
    await ok(
      {
        method: 'POST',
        url: `/api/workspaces/${W1}/dms`,
        token: A.token,
        payload: { userId: C.id },
      },
      201,
    )
  ).id as string;
  pub = await postWithFile(A.token, pubId, `${SECRET}-msg-pub`);
  priv = await postWithFile(A.token, privId, `${SECRET}-msg-priv`);
  pub2 = await postWithFile(A.token, pub2Id, `${SECRET}-msg-pub2`);
  dm = await postWithFile(A.token, dmId, `${SECRET}-msg-dm`);

  const inv1 = await ok({
    method: 'POST',
    url: `/api/workspaces/${W1}/invitations`,
    token: A.token,
    payload: {},
  });
  invActive = { id: inv1.id, token: inv1.token };
  const inv2 = await ok({
    method: 'POST',
    url: `/api/workspaces/${W1}/invitations`,
    token: A.token,
    payload: {},
  });
  invRevoked = { id: inv2.id, token: inv2.token };
  await ok(
    { method: 'DELETE', url: `/api/workspaces/${W1}/invitations/${inv2.id}`, token: A.token },
    204,
  );

  // A のアバター
  const avatar = multipart([
    { name: 'file', filename: 'a.png', contentType: 'image/png', data: png() },
  ]);
  await ok(
    {
      method: 'PUT',
      url: '/api/me/avatar',
      token: A.token,
      payload: avatar.payload,
      contentType: avatar.contentType,
    },
    200,
  );

  // K は、キックされる(ChannelMember の行も消える)
  await ok(
    { method: 'POST', url: `/api/workspaces/${W1}/members/${K.id}/kick`, token: A.token },
    204,
  );

  ids = [W1, pub.ch, priv.ch, pub2.ch, dm.ch, A.id, B.id, C.id, K.id, priv.att, pub2.att, dm.att];
}, 120_000);

afterAll(async () => {
  await app.close();
  await testDb.close();
  await temp.close();
});

// ---------------------------------------------------------------------------
// ルートごとの、期待の表を使う道具
// ---------------------------------------------------------------------------

/** 正しい JSON の本文(extra・型違いなどの、基準にする) */
const BODIES: Record<string, (t: Target) => Record<string, unknown>> = {
  'POST /api/auth/register': () => ({ username: `sec_new_${++counter}`, password: PASSWORD }),
  'POST /api/auth/login': () => ({ username: `${SECRET}_nobody`, password: PASSWORD }),
  'POST /api/auth/recover': () => ({
    username: `${SECRET}_nobody`,
    recoveryCode: 'x',
    newPassword: PASSWORD,
  }),
  'PATCH /api/me': () => ({ displayName: 'name' }),
  'POST /api/workspaces': () => ({ name: 'w' }),
  'POST /api/workspaces/:ws/channels': () => ({ name: 'ch', type: 'public' }),
  'POST /api/workspaces/:ws/dms': (t) => ({ userId: t.userId }),
  'POST /api/workspaces/:ws/invitations': () => ({ expiresInDays: 7, maxUses: 10 }),
  'POST /api/channels/:ch/members': (t) => ({ userId: t.userId }),
  'PATCH /api/channels/:ch/me': () => ({ muted: true }),
  'POST /api/channels/:ch/read': () => ({ messageId: 1 }),
  'POST /api/channels/:ch/messages': () => ({ body: 'hi' }),
  'POST /api/messages/:id/thread/read': () => ({ messageId: 1 }),
  'POST /api/messages/:id/replies': () => ({ body: 'hi' }),
  'PATCH /api/messages/:id': () => ({ body: 'edited' }),
};

const FORM_KEYS = ['POST /api/channels/:ch/messages', 'PUT /api/me/avatar'];

/** 経路の :name が、どの種類の ID か */
function kindOf(spec: Spec, name: string): keyof Target {
  if (name !== 'id') return name as keyof Target;
  if (spec.url.includes('/attachments/')) return 'att';
  if (spec.url.includes('/invitations/')) return 'inv';
  return 'msg';
}

function build(
  spec: Spec,
  t: Target,
  override?: (kind: keyof Target) => string | undefined,
): string {
  return spec.url.replace(/:([a-zA-Z]+)/g, (_m, name: string) => {
    const kind = kindOf(spec, name);
    return override?.(kind) ?? t[kind];
  });
}

const hasParams = (spec: Spec) => /:[a-zA-Z]+/.test(spec.url);

/** A が、正しく使える対象(Origin・認証・入力のテストの基準) */
function own(): Target {
  return {
    ws: W1,
    ch: pub.ch,
    id: pub.msg,
    msg: pub.msg,
    att: pub.att,
    inv: invActive.id,
    userId: B.id,
    token: invActive.token,
    emoji: EMOJI,
  };
}

/** 被害者の持ち物(attacker が、アクセスしてはならないもの) */
const victimTargets = (): Record<string, Target> => ({
  priv: { ...own(), ch: priv.ch, msg: priv.msg, att: priv.att, id: priv.msg, userId: A.id },
  pub2: { ...own(), ch: pub2.ch, msg: pub2.msg, att: pub2.att, id: pub2.msg, userId: A.id },
  dm: { ...own(), ch: dm.ch, msg: dm.msg, att: dm.att, id: dm.msg, userId: A.id },
});

/** 呼び出しの引数(メソッド・URL・本文)を、ルートの種類に合わせて作る */
function request(
  spec: Spec,
  t: Target,
): Pick<CallOptions, 'method' | 'url' | 'payload' | 'contentType'> {
  const base = { method: spec.method, url: build(spec, t) };
  if (spec.key === 'PUT /api/me/avatar') {
    const f = multipart([
      { name: 'file', filename: 'a.png', contentType: 'image/png', data: png() },
    ]);
    return { ...base, payload: f.payload, contentType: f.contentType };
  }
  const body = BODIES[spec.key];
  if (body) return { ...base, payload: body(t) };
  return base;
}

function expectNoLeak(res: LightMyRequestResponse) {
  const text = res.body + JSON.stringify(res.headers);
  expect(text).not.toContain(SECRET);
  for (const id of ids) expect(text).not.toContain(id);
}

// ---------------------------------------------------------------------------
// 表の網羅
// ---------------------------------------------------------------------------

describe('ルートの網羅(新しいルートを足して、ここに入れ忘れると、失敗する)', () => {
  const routeKey = (r: { method: string; url: string }) => `${r.method} ${r.url}`;

  it('サーバーが登録した全ルートが、表にある。表にあるルートは、全部登録されている', () => {
    const registered = app.registeredRoutes.map(routeKey).sort();
    expect(registered.filter((k) => !(k in ACCESS))).toEqual([]);
    expect(Object.keys(ACCESS).filter((k) => !registered.includes(k))).toEqual([]);
    expect(new Set(registered).size).toBe(registered.length);
  });

  it('認可が「なし」のルートは、許可リストの 4 つだけ(招待の確認・受諾は、requireUser)', () => {
    const publics = SPECS.filter((s) => s.access === 'public')
      .map((s) => s.key)
      .sort();
    expect(publics).toEqual(PUBLIC_KEYS);
    expect(ACCESS['GET /api/invitations/:token']).toBe('token');
    expect(ACCESS['POST /api/invitations/:token/accept']).toBe('token');
  });

  it('本文を持つルートは、正しい本文の見本が、表にある(入力のテストの対象から、漏れない)', () => {
    for (const key of Object.keys(BODIES)) expect(ACCESS[key], key).toBeDefined();
    // POST・PUT・PATCH で、本文の見本も、フォームの印もないルートは、本文を読まないルートだけ
    const noBody = SPECS.filter(
      (s) =>
        ['POST', 'PUT', 'PATCH'].includes(s.method) && !BODIES[s.key] && !FORM_KEYS.includes(s.key),
    ).map((s) => s.key);
    expect(noBody.sort()).toEqual(
      [
        'POST /api/auth/logout',
        'POST /api/channels/:ch/join',
        'POST /api/channels/:ch/leave',
        'POST /api/invitations/:token/accept',
        'POST /api/workspaces/:ws/members/:userId/kick',
        'PUT /api/messages/:id/reactions/:emoji',
      ].sort(),
    );
  });
});

// ---------------------------------------------------------------------------
// (1) 認証
// ---------------------------------------------------------------------------

describe('(1) 認証: 公開ルート以外は、未ログインで 401', () => {
  const protectedSpecs = SPECS.filter((s) => s.access !== 'public');

  it.each(protectedSpecs.map((s) => [s.key, s] as const))('%s', async (_key, spec) => {
    // 退出済み(ログアウトで、セッションが消えた)の Cookie
    const gone = await createPerson();
    await ok({ method: 'POST', url: '/api/auth/logout', token: gone.token }, 204);
    const before = await snapshot();
    for (const token of [undefined, 'garbage', 'x'.repeat(200), gone.token]) {
      const res = await call({
        ...request(spec, own()),
        ...(token === undefined ? {} : { token }),
      });
      expect(res.statusCode, `${spec.key} (token=${token?.slice(0, 8)}): ${res.body}`).toBe(401);
      expect(res.json().code).toBe('unauthorized');
      expectNoLeak(res);
    }
    expect(await snapshot()).toBe(before);
  });

  it('公開ルートは、未ログインでも、401 にならない', async () => {
    expect((await call({ method: 'GET', url: '/health' })).statusCode).toBe(200);
    for (const key of PUBLIC_KEYS.filter((k) => k !== 'GET /health')) {
      const [method, url] = key.split(' ') as [string, string];
      const res = await call({ method, url, payload: {} });
      expect(res.statusCode, key).toBe(400);
    }
  });
});

// ---------------------------------------------------------------------------
// (2) Origin
// ---------------------------------------------------------------------------

describe('(2) Origin: 状態を変える全ルートは、Origin がない・許可されていないとき 403 で、何も変更されない', () => {
  const mutating = SPECS.filter(isMutating);
  const badOrigins: Array<string | null> = [
    null,
    'http://evil.example',
    `${ORIGIN}.evil.example`,
    'http://localhost:5174',
    'null',
    '',
    ORIGIN.toUpperCase(),
  ];

  it.each(mutating.map((s) => [s.key, s] as const))('%s', async (_key, spec) => {
    const before = await snapshot();
    for (const origin of badOrigins) {
      const res = await call({
        ...request(spec, own()),
        origin,
        ...(spec.access === 'public' ? {} : { token: A.token }),
      });
      expect(res.statusCode, `${spec.key} (origin=${origin}): ${res.body}`).toBe(403);
      expect(res.json().code).toBe('forbidden_origin');
      expectNoLeak(res);
    }
    expect(await snapshot()).toBe(before);
  });

  it('GET は、Origin がなくても、通る(状態を変えないため)。状態を変えるルートは、GET に登録されていない', async () => {
    const res = await call({ method: 'GET', url: '/api/me', token: A.token, origin: null });
    expect(res.statusCode).toBe(200);
    expect(SPECS.filter((s) => s.method === 'GET' && BODIES[s.key])).toEqual([]);
  });

  it('許可された Origin なら、状態を変えるルートも通る(拒否が、他の理由でないことの確認)', async () => {
    const res = await call({
      method: 'PATCH',
      url: '/api/me',
      token: A.token,
      payload: { displayName: 'A' },
    });
    expect(res.statusCode).toBe(200);
  });
});

// ---------------------------------------------------------------------------
// (3) 認可(IDOR)
// ---------------------------------------------------------------------------

describe('(3) 認可(IDOR): 他人の ID に差し替えても、存在を隠した 404(または §4 の 403)で、何も漏れず、何も変わらない', () => {
  type Attacker = { name: string; person: () => Person };
  const attackers: Attacker[] = [
    { name: 'X(無関係の人)', person: () => X },
    { name: 'B(同じワークスペースのメンバー。そのチャンネルの非参加者)', person: () => B },
    { name: 'K(キックされた人)', person: () => K },
  ];

  /** その攻撃者・対象に対する、設計書 §4 の期待のステータス(null: 正当なアクセスなので、確かめない) */
  function expected(spec: Spec, who: string, target: string): number | null {
    const isX = who.startsWith('X');
    const isB = who.startsWith('B');
    const isK = who.startsWith('K');
    switch (spec.access) {
      case 'ws':
        // §4.1: kicked は 403、Membership の行がなければ 404。B は、正当なメンバー
        return isX ? 404 : isK ? 403 : null;
      case 'wsOwner':
        return isX ? 404 : 403; // kicked も、メンバーも 403(requireOwner)
      case 'avatar':
        // 本人・同じワークスペースの active なメンバー以外は、同じ 404
        return isB ? null : 404;
      case 'channel':
      case 'message':
      case 'attachment':
        if (spec.key === 'POST /api/channels/:ch/join') {
          // §4.4: 存在しない・プライベート・DM は 404。kicked は 403(パブリックだけ)。B は、正当に参加できる
          if (target === 'pub2') return isX ? 404 : isK ? 403 : null;
          return 404;
        }
        if (spec.key === 'DELETE /api/channels/:ch') {
          // §4.4: オーナーでなく、パブリックで、active なメンバーなら 403(存在を知っている)。それ以外は 404
          if (target === 'pub2' && isB) return 403;
          return 404;
        }
        return 404;
      default:
        return null;
    }
  }

  const idorSpecs = SPECS.filter((s) =>
    ['ws', 'wsOwner', 'channel', 'message', 'attachment', 'avatar'].includes(s.access),
  );

  for (const spec of idorSpecs) {
    describe(spec.key, () => {
      const targetNames =
        spec.access === 'ws' || spec.access === 'wsOwner' || spec.access === 'avatar'
          ? ['priv']
          : ['priv', 'pub2', 'dm'];
      for (const attacker of attackers) {
        for (const targetName of targetNames) {
          it(`${attacker.name} → ${targetName}`, async () => {
            const who = attacker.name;
            const status = expected(spec, who, targetName);
            if (status === null) return;
            const person = attacker.person();
            const target = victimTargets()[targetName]!;
            const before = await snapshot();

            const res = await call({ ...request(spec, target), token: person.token });
            expect(res.statusCode, `${spec.key}: ${res.body}`).toBe(status);
            expectNoLeak(res);

            if (status === 404) {
              // 存在しない ID と、見分けがつかない(状態も、本文も同じ)
              const baseline = await call({ ...request(spec, NONEXISTENT), token: person.token });
              expect(baseline.statusCode).toBe(404);
              expect(res.json()).toEqual(baseline.json());
              expect(res.headers['content-type']).toBe(baseline.headers['content-type']);
            }
            expect(await snapshot()).toBe(before);
          });
        }
      }
    });
  }

  it('招待のトークン: 取り消された・存在しないトークンは、同じ 404。キックされた人も、有効なトークンで同じ 404', async () => {
    const results: Array<{ status: number; body: unknown }> = [];
    const fresh = await createPerson();
    for (const [person, token] of [
      [fresh, invRevoked.token],
      [await createPerson(), NONEXISTENT.token],
      [K, invActive.token],
    ] as const) {
      for (const path of [`/api/invitations/${token}`, `/api/invitations/${token}/accept`]) {
        const method = path.endsWith('/accept') ? 'POST' : 'GET';
        const before = await snapshot();
        const res = await call({ method, url: path, token: person.token });
        expect(res.statusCode, path).toBe(404);
        expectNoLeak(res);
        results.push({ status: res.statusCode, body: res.json() });
        expect(await snapshot()).toBe(before);
      }
    }
    for (const r of results) expect(r).toEqual(results[0]);
  });

  it('他人のユーザー ID を、自分のワークスペースの操作に差し替えても、通らない(DM・キック・キック解除・チャンネルへの招待)', async () => {
    const before = await snapshot();
    // X は、自分のワークスペース W2 のオーナー。A・B は、W2 のメンバーではない
    const xPriv = (
      await ok({
        method: 'POST',
        url: `/api/workspaces/${W2}/channels`,
        token: X.token,
        payload: { name: 'x-priv', type: 'private' },
      })
    ).id as string;
    const withSnapshot = (await snapshot()) !== before; // xPriv の作成は、状態を変える
    expect(withSnapshot).toBe(true);
    const after = await snapshot();
    const cases: Array<[CallOptions, number]> = [
      [
        {
          method: 'POST',
          url: `/api/workspaces/${W2}/dms`,
          token: X.token,
          payload: { userId: A.id },
        },
        400,
      ],
      [
        {
          method: 'POST',
          url: `/api/channels/${xPriv}/members`,
          token: X.token,
          payload: { userId: A.id },
        },
        400,
      ],
      [{ method: 'POST', url: `/api/workspaces/${W2}/members/${A.id}/kick`, token: X.token }, 404],
      [{ method: 'DELETE', url: `/api/workspaces/${W2}/kicked/${A.id}`, token: X.token }, 404],
    ];
    for (const [options, status] of cases) {
      const res = await call(options);
      expect(res.statusCode, `${options.method} ${options.url}: ${res.body}`).toBe(status);
      expectNoLeak(res);
    }
    expect(await snapshot()).toBe(after);
  });

  it('対照: 正当な人には、同じルートが通る(404 が、ルートの不備でないことの確認)', async () => {
    expect(
      (await call({ method: 'GET', url: `/api/channels/${priv.ch}/messages`, token: A.token }))
        .statusCode,
    ).toBe(200);
    expect(
      (await call({ method: 'GET', url: `/api/attachments/${priv.att}`, token: A.token }))
        .statusCode,
    ).toBe(200);
    expect(
      (await call({ method: 'GET', url: `/api/workspaces/${W1}/channels/admin`, token: A.token }))
        .statusCode,
    ).toBe(200);
    expect(
      (await call({ method: 'GET', url: `/api/workspaces/${W1}/invitations`, token: A.token }))
        .statusCode,
    ).toBe(200);
    // B(同じワークスペース)は、A のアバターを取れる。K(キックされた)・X(無関係)は、取れない
    expect(
      (await call({ method: 'GET', url: `/api/users/${A.id}/avatar`, token: B.token })).statusCode,
    ).toBe(200);
    expect(
      (await call({ method: 'GET', url: `/api/users/${A.id}/avatar`, token: A.token })).statusCode,
    ).toBe(200);
  });
});

// ---------------------------------------------------------------------------
// (4) 入力
// ---------------------------------------------------------------------------

describe('(4) 入力: 不正な入力は、4xx になり、500 にならず、何も変更されない', () => {
  const MALFORMED_IDS = [
    'not-a-uuid',
    '0',
    '-1',
    '1.5',
    '1e3',
    '9'.repeat(40),
    "'%20OR%201%3D1--",
    '..%2F..%2Fetc%2Fpasswd',
    'a'.repeat(3000),
    '%00',
    '%E0%A4%A',
    '%F0%9F%91',
    '00000000-0000-0000-0000-000000000000',
    'ＡＢＣ',
  ];

  const withParams = SPECS.filter((s) => hasParams(s) && s.access !== 'token');
  it.each(withParams.map((s) => [s.key, s] as const))('不正な形式の ID: %s', async (_key, spec) => {
    const before = await snapshot();
    for (const bad of MALFORMED_IDS) {
      const res = await call({
        ...request(spec, own()),
        url: build(spec, own(), (kind) => (kind === 'emoji' ? undefined : bad)),
        token: A.token,
      });
      expect(
        [400, 404, 414],
        `${spec.key} id=${bad.slice(0, 20)}: ${res.statusCode} ${res.body}`,
      ).toContain(res.statusCode);
      expectNoLeak(res);
    }
    expect(await snapshot()).toBe(before);
  });

  it('不正な形式の招待トークン(ユーザーごとに数える失敗の上限に、当たらないよう、人を変える)', async () => {
    for (const spec of SPECS.filter((s) => s.access === 'token')) {
      for (const bad of MALFORMED_IDS) {
        const person = await createPerson();
        const res = await call({
          method: spec.method,
          url: build(spec, own(), (kind) => (kind === 'token' ? bad : undefined)),
          token: person.token,
        });
        expect(
          [400, 404, 414],
          `${spec.key} token=${bad.slice(0, 20)}: ${res.statusCode}`,
        ).toContain(res.statusCode);
      }
    }
  }, 120_000);

  it('不正な絵文字(パスの :emoji)', async () => {
    const before = await snapshot();
    for (const method of ['PUT', 'DELETE']) {
      for (const bad of [
        'abc',
        'x'.repeat(2000),
        '%00',
        '%F0%9F%91',
        '%E0%A4%A',
        '1',
        '%20',
        '👍👍👍👍👍👍👍👍👍👍👍👍',
      ]) {
        const res = await call({
          method,
          url: `/api/messages/${pub.msg}/reactions/${bad.startsWith('%') || /^[a-z0-9]+$/.test(bad) ? bad : encodeURIComponent(bad)}`,
          token: A.token,
        });
        expect(
          [400, 404, 414],
          `${method} ${bad.slice(0, 20)}: ${res.statusCode} ${res.body}`,
        ).toContain(res.statusCode);
      }
    }
    expect(await snapshot()).toBe(before);
  });

  const jsonSpecs = SPECS.filter((s) => BODIES[s.key]);

  describe('不正な JSON・本文の形', () => {
    it.each(SPECS.filter(isMutating).map((s) => [s.key, s] as const))(
      '壊れた JSON: %s',
      async (_key, spec) => {
        const before = await snapshot();
        for (const raw of ['{', '{"a":', '{"a":1,}', "{'a':1}", '\u0000', '{"a":1}}']) {
          const res = await call({
            ...request(spec, own()),
            payload: raw,
            contentType: 'application/json',
            ...(spec.access === 'public' ? {} : { token: A.token }),
          });
          expect(
            [400, 415],
            `${spec.key} ${JSON.stringify(raw)}: ${res.statusCode} ${res.body}`,
          ).toContain(res.statusCode);
          expectNoLeak(res);
        }
        expect(await snapshot()).toBe(before);
      },
    );

    it.each(jsonSpecs.map((s) => [s.key, s] as const))(
      'オブジェクトでない JSON: %s',
      async (_key, spec) => {
        const before = await snapshot();
        for (const raw of ['[]', 'null', '"x"', '123', 'true', '[{"a":1}]']) {
          const res = await call({
            ...request(spec, own()),
            payload: raw,
            contentType: 'application/json',
            ...(spec.access === 'public' ? {} : { token: A.token }),
          });
          expect(res.statusCode, `${spec.key} ${raw}: ${res.body}`).toBe(400);
        }
        expect(await snapshot()).toBe(before);
      },
    );

    it.each(jsonSpecs.map((s) => [s.key, s] as const))(
      '余分な項目は、拒否する: %s',
      async (_key, spec) => {
        const before = await snapshot();
        const body = { ...BODIES[spec.key]!(own()), zzExtra: 1 };
        const res = await call({
          ...request(spec, own()),
          payload: body,
          ...(spec.access === 'public' ? {} : { token: A.token }),
        });
        expect(res.statusCode, `${spec.key}: ${res.body}`).toBe(400);
        expect(res.json().code).toBe('validation_error');
        expect(await snapshot()).toBe(before);
      },
    );

    it.each(jsonSpecs.map((s) => [s.key, s] as const))(
      '型の違い・巨大な値は、拒否する: %s',
      async (_key, spec) => {
        const before = await snapshot();
        const base = BODIES[spec.key]!(own());
        for (const [field, original] of Object.entries(base)) {
          const candidates: unknown[] = [null, [], {}, 'x'.repeat(300_000)];
          if (typeof original !== 'number') candidates.push(12345);
          else candidates.push(-1, 0, 1.5, 2 ** 60, '1');
          if (typeof original !== 'boolean') candidates.push(true);
          else candidates.push('true', 1);
          if (typeof original !== 'string') candidates.push('1');
          for (const value of candidates) {
            const res = await call({
              ...request(spec, own()),
              payload: { ...base, [field]: value },
              ...(spec.access === 'public' ? {} : { token: A.token }),
            });
            expect(
              res.statusCode,
              `${spec.key} ${field}=${JSON.stringify(value).slice(0, 30)}: ${res.body.slice(0, 100)}`,
            ).toBe(400);
          }
        }
        expect(await snapshot()).toBe(before);
      },
    );

    it.each(jsonSpecs.map((s) => [s.key, s] as const))(
      '文字列の NUL(\\u0000)は、拒否する(DB が、500 を返さない): %s',
      async (_key, spec) => {
        const before = await snapshot();
        const base = BODIES[spec.key]!(own());
        for (const [field, original] of Object.entries(base)) {
          if (typeof original !== 'string') continue;
          for (const value of ['a\u0000b', '\u0000']) {
            const res = await call({
              ...request(spec, own()),
              payload: { ...base, [field]: value },
              ...(spec.access === 'public' ? {} : { token: A.token }),
            });
            expect(
              [400, 401, 404],
              `${spec.key} ${field}=${JSON.stringify(value)}: ${res.statusCode} ${res.body.slice(0, 100)}`,
            ).toContain(res.statusCode);
          }
        }
        expect(await snapshot()).toBe(before);
      },
    );

    it.each(jsonSpecs.map((s) => [s.key, s] as const))(
      '上限を超える本文は、413: %s',
      async (_key, spec) => {
        const before = await snapshot();
        const huge = JSON.stringify({
          ...BODIES[spec.key]!(own()),
          pad: 'x'.repeat(2 * 1024 * 1024),
        });
        const res = await call({
          ...request(spec, own()),
          payload: huge,
          contentType: 'application/json',
          ...(spec.access === 'public' ? {} : { token: A.token }),
        });
        expect(res.statusCode, `${spec.key}: ${res.body.slice(0, 100)}`).toBe(413);
        expect(await snapshot()).toBe(before);
      },
    );

    it('JSON でも multipart でもない Content-Type は、415(500 にならない)', async () => {
      for (const spec of jsonSpecs) {
        const res = await call({
          ...request(spec, own()),
          payload: 'hello',
          contentType: 'text/plain',
          ...(spec.access === 'public' ? {} : { token: A.token }),
        });
        expect([400, 415], `${spec.key}: ${res.body}`).toContain(res.statusCode);
      }
    });
  });

  describe('multipart(投稿・アバター)', () => {
    it('壊れた multipart・境界のない multipart・ファイルのない multipart は、4xx(500 にならない)', async () => {
      const before = await snapshot();
      const cases: Array<[string, string, string | Buffer]> = [
        ['POST', `/api/channels/${pub.ch}/messages`, 'garbage'],
        ['PUT', '/api/me/avatar', 'garbage'],
      ];
      for (const [method, url, payload] of cases) {
        for (const contentType of [
          'multipart/form-data',
          'multipart/form-data; boundary=',
          'multipart/form-data; boundary=zz',
        ]) {
          const res = await call({ method, url, token: A.token, payload, contentType });
          expect(
            res.statusCode,
            `${method} ${url} ${contentType}: ${res.body}`,
          ).toBeGreaterThanOrEqual(400);
          expect(res.statusCode, `${method} ${url} ${contentType}`).toBeLessThan(500);
        }
      }
      // フィールドだけ(ファイルなし)
      const empty = multipart([]);
      const noFile = await call({
        method: 'PUT',
        url: '/api/me/avatar',
        token: A.token,
        payload: empty.payload,
        contentType: empty.contentType,
      });
      expect(noFile.statusCode).toBe(400);
      expect(await snapshot()).toBe(before);
    });

    it('余分な項目・ファイルでない値・本文の型違いは、拒否する(投稿の multipart)', async () => {
      const before = await snapshot();
      const send = async (parts: Parameters<typeof multipart>[0]) => {
        const f = multipart(parts);
        return call({
          method: 'POST',
          url: `/api/channels/${pub.ch}/messages`,
          token: A.token,
          payload: f.payload,
          contentType: f.contentType,
        });
      };
      for (const parts of [
        [
          { name: 'body', value: 'hi' },
          { name: 'zzExtra', value: '1' },
        ],
        [
          { name: 'body', value: 'hi' },
          { name: 'body', value: 'twice' },
        ],
        [{ name: 'files', value: 'not a file' }],
        [{ name: 'body', value: 'x'.repeat(300_000) }],
        [{ name: 'body', filename: 'a.txt', contentType: 'text/plain', data: Buffer.from('hi') }],
      ]) {
        const res = await send(parts);
        expect(
          res.statusCode,
          `${JSON.stringify(parts).slice(0, 80)}: ${res.body}`,
        ).toBeGreaterThanOrEqual(400);
        expect(res.statusCode).toBeLessThan(500);
      }
      expect(await snapshot()).toBe(before);
    });

    it('アバター: 画像でないファイル・上限を超えるファイル・余分な項目は、拒否する', async () => {
      const before = await snapshot();
      const put = async (parts: Parameters<typeof multipart>[0]) => {
        const f = multipart(parts);
        return call({
          method: 'PUT',
          url: '/api/me/avatar',
          token: A.token,
          payload: f.payload,
          contentType: f.contentType,
        });
      };
      const notImage = await put([
        {
          name: 'file',
          filename: 'a.png',
          contentType: 'image/png',
          data: Buffer.from('<script>alert(1)</script>'),
        },
      ]);
      expect([400, 415]).toContain(notImage.statusCode);
      const tooBig = await put([
        {
          name: 'file',
          filename: 'a.png',
          contentType: 'image/png',
          data: fileOfSize(PNG_HEADER, 3 * 1024 * 1024),
        },
      ]);
      expect(tooBig.statusCode).toBe(413);
      const extra = await put([
        { name: 'file', filename: 'a.png', contentType: 'image/png', data: png() },
        { name: 'zzExtra', value: '1' },
      ]);
      expect(extra.statusCode, extra.body).toBeGreaterThanOrEqual(400);
      expect(extra.statusCode).toBeLessThan(500);
      expect(await snapshot()).toBe(before);
    });
  });

  describe('クエリ文字列', () => {
    const cases: Array<[string, string[], 'bad' | 'safe']> = [
      [
        'GET /api/channels/:ch/messages',
        [
          '?cursor=abc',
          '?cursor=-1',
          '?cursor=0',
          '?cursor=1.5',
          '?cursor=99999999999999999999',
          '?cursor=%00',
          '?cursor=1&cursor=2',
          '?cursor=',
        ],
        'bad',
      ],
      [
        'GET /api/messages/:id/replies',
        [
          '?cursor=abc',
          '?cursor=-1',
          '?cursor=0',
          '?cursor=1.5',
          '?cursor=99999999999999999999',
          '?cursor=1&cursor=2',
        ],
        'bad',
      ],
      [
        'GET /api/workspaces/:ws/search',
        [
          '',
          '?q=',
          '?q=a',
          `?q=${'x'.repeat(10_000)}`,
          '?q=ab&cursor=bad',
          '?q[]=ab',
          '?q=ab&q=cd',
          '?q=ab&cursor=-1',
        ],
        'bad',
      ],
      [
        'GET /api/workspaces/:ws/search',
        ['?q=%25%25', '?q=__', '?q=%5C%5C', '?q=%00%00', '?q=%E0%A4%A'],
        'safe',
      ],
      [
        'GET /api/workspaces/:ws/channels',
        ['?joinable=abc', '?joinable[]=1', '?joinable=1&joinable=2', '?zz=1'],
        'safe',
      ],
      [
        'GET /api/channels/:ch/members',
        [`?q=${'x'.repeat(10_000)}`, '?q[]=a', '?q=%00', '?q=%25'],
        'safe',
      ],
      ['GET /api/users/:userId/avatar', [`?v=${'x'.repeat(10_000)}`, '?v[]=x', '?v=%00'], 'safe'],
    ];
    for (const [key, queries, mode] of cases) {
      it(`${key}(${mode === 'bad' ? '不正な値は 400' : '500 にならない'})`, async () => {
        const spec = SPECS.find((s) => s.key === key)!;
        const t = key.includes('/avatar') ? { ...own(), userId: A.id } : own();
        for (const query of queries) {
          const res = await call({ method: 'GET', url: build(spec, t) + query, token: A.token });
          if (mode === 'bad') {
            expect(res.statusCode, `${query.slice(0, 40)}: ${res.body}`).toBe(400);
          } else {
            expect(res.statusCode, `${query.slice(0, 40)}: ${res.body}`).toBeLessThan(500);
          }
        }
      });
    }
  });
});
