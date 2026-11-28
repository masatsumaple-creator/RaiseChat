import { and, eq } from 'drizzle-orm';
import type { FastifyInstance, LightMyRequestResponse } from 'fastify';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { io as connectIo, type Socket as ClientSocket } from 'socket.io-client';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { buildApp } from '../app';
import { loadChannelCounts } from '../channels/unread';
import { loadConfig } from '../config';
import { channelMembers, channels, memberships, mentions } from '../db/schema';
import { SESSION_COOKIE_NAME } from '../session-cookie';
import { LocalDiskStorage } from '../storage/storage';
import { createTestDatabase } from '../test/db';
import { makeTempDir } from '../test/files';

const ORIGIN = 'http://localhost:5173';
const PASSWORD = 'correct-horse-battery';

let testDb: Awaited<ReturnType<typeof createTestDatabase>>;
let temp: Awaited<ReturnType<typeof makeTempDir>>;
let storage: LocalDiskStorage;
const apps: FastifyInstance[] = [];
const sockets: ClientSocket[] = [];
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
  for (const s of sockets.splice(0)) s.disconnect();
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
  const username = `unr_user_${counter}`;
  const res = await app.inject({
    method: 'POST',
    url: '/api/auth/register',
    headers: { origin: ORIGIN },
    payload: { username, password: PASSWORD },
    remoteAddress: `10.240.${Math.floor(counter / 250)}.${counter % 250}`,
  });
  expect(res.statusCode).toBe(201);
  const token = res.cookies.find((c) => c.name === SESSION_COOKIE_NAME)!.value;
  return { username, token, id: res.json().user.id as string };
}

function send(
  app: FastifyInstance,
  method: 'GET' | 'POST' | 'PATCH' | 'DELETE',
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

async function newWorkspace(app: FastifyInstance, owner: TestUser, name = 'A') {
  const res = await send(app, 'POST', owner, '/api/workspaces', { name });
  expect(res.statusCode).toBe(201);
  return res.json().id as string;
}

async function addMember(ws: string, user: TestUser) {
  await testDb.db.insert(memberships).values({ workspaceId: ws, userId: user.id, role: 'member' });
}

async function channel(
  app: FastifyInstance,
  user: TestUser,
  ws: string,
  name: string,
  type: 'public' | 'private' = 'public',
) {
  const res = await send(app, 'POST', user, `/api/workspaces/${ws}/channels`, { name, type });
  expect(res.statusCode, res.body).toBe(201);
  return res.json().id as string;
}

async function join(app: FastifyInstance, user: TestUser, ch: string) {
  expect((await send(app, 'POST', user, `/api/channels/${ch}/join`)).statusCode).toBe(200);
}

const post = async (app: FastifyInstance, user: TestUser, ch: string, body: string) => {
  const res = await send(app, 'POST', user, `/api/channels/${ch}/messages`, { body });
  expect(res.statusCode, res.body).toBe(201);
  return res.json() as { id: number };
};
const reply = async (app: FastifyInstance, user: TestUser, root: number, body: string) => {
  const res = await send(app, 'POST', user, `/api/messages/${root}/replies`, { body });
  expect(res.statusCode, res.body).toBe(201);
  return res.json() as { id: number };
};
const markRead = (
  app: FastifyInstance,
  user: TestUser | undefined,
  ch: string,
  messageId: unknown,
) => send(app, 'POST', user, `/api/channels/${ch}/read`, { messageId });

interface ListedChannel {
  id: string;
  unreadCount: number;
  mentionCount: number;
}
async function counts(app: FastifyInstance, user: TestUser, ws: string) {
  const res = await send(app, 'GET', user, `/api/workspaces/${ws}/channels`);
  expect(res.statusCode).toBe(200);
  return new Map(
    (res.json() as ListedChannel[]).map((c) => [
      c.id,
      { unread: c.unreadCount, mention: c.mentionCount },
    ]),
  );
}
async function position(ch: string, user: TestUser) {
  const [row] = await testDb.db
    .select({ p: channelMembers.lastReadMessageId })
    .from(channelMembers)
    .where(and(eq(channelMembers.channelId, ch), eq(channelMembers.userId, user.id)));
  return row?.p;
}

async function setup() {
  const app = makeApp();
  const owner = await createUser(app);
  const alice = await createUser(app);
  const bob = await createUser(app);
  const ws = await newWorkspace(app, owner);
  await addMember(ws, alice);
  await addMember(ws, bob);
  const open = await channel(app, owner, ws, 'open');
  await join(app, alice, open);
  await join(app, bob, open);
  return { app, owner, alice, bob, ws, open };
}

describe('未読数・メンション数(GET /workspaces/:ws/channels。FR-401、402)', () => {
  it('トップレベルの、他の人の、削除済みでないメッセージだけを数える(返信・自分の投稿・削除済みは数えない)', async () => {
    const { app, owner, alice, ws, open } = await setup();
    await post(app, owner, open, '一つ目');
    const root = await post(app, owner, open, '二つ目');
    const gone = await post(app, owner, open, '消す');
    await post(app, alice, open, 'aliceの投稿'); // 自分の投稿
    await reply(app, owner, root.id, '返信'); // 返信
    await send(app, 'DELETE', owner, `/api/messages/${gone.id}`);
    expect((await counts(app, alice, ws)).get(open)).toEqual({ unread: 2, mention: 0 });
    // オーナーから見ると、alice の 1 件だけ
    expect((await counts(app, owner, ws)).get(open)).toEqual({ unread: 1, mention: 0 });
  });

  it('メンション数は、トップレベルとスレッドの返信の両方の、未読のものを数える。削除済み・既読は、数えない', async () => {
    const { app, owner, alice, ws, open } = await setup();
    const root = await post(app, owner, open, `親 @${alice.username}`);
    await reply(app, owner, root.id, `返信 @${alice.username}`);
    const gone = await post(app, owner, open, `消す @${alice.username}`);
    await send(app, 'DELETE', owner, `/api/messages/${gone.id}`);
    expect((await counts(app, alice, ws)).get(open)).toEqual({ unread: 1, mention: 2 });
    // 既読(read_at あり)は、数えない
    await testDb.db
      .update(mentions)
      .set({ readAt: new Date() })
      .where(eq(mentions.messageId, root.id));
    expect((await counts(app, alice, ws)).get(open)!.mention).toBe(1);
    // ほかの人には、影響しない
    expect((await counts(app, owner, ws)).get(open)!.mention).toBe(0);
  });

  it('チャンネルごとに、別々に数える。DM も同じ。数が 0 のチャンネルも、0 で返る。未参加のパブリックの一覧は、0', async () => {
    const { app, owner, alice, bob, ws, open } = await setup();
    const other = await channel(app, owner, ws, 'other');
    await join(app, alice, other);
    const dm = (
      await send(app, 'POST', owner, `/api/workspaces/${ws}/dms`, { userId: alice.id })
    ).json().id as string;
    await post(app, owner, open, 'a');
    await post(app, owner, open, 'b');
    await post(app, owner, dm, 'dm');
    const result = await counts(app, alice, ws);
    expect(result.get(open)).toEqual({ unread: 2, mention: 0 });
    expect(result.get(other)).toEqual({ unread: 0, mention: 0 });
    expect(result.get(dm)).toEqual({ unread: 1, mention: 0 });
    // 参加しているチャンネル・DM だけが、結果に入る(alice は、general に参加していない)
    expect([...result.keys()].sort()).toEqual([open, other, dm].sort());
    // 未参加のパブリック(bob は other に未参加)
    const joinable = (
      await send(app, 'GET', bob, `/api/workspaces/${ws}/channels?joinable=1`)
    ).json() as ListedChannel[];
    expect(joinable.map((c) => c.id)).toContain(other);
    expect(joinable.every((c) => c.unreadCount === 0 && c.mentionCount === 0)).toBe(true);
  });

  it('大量のメッセージ・多くのチャンネルでも、1 回の問い合わせで数える', async () => {
    const { app, owner, alice, ws, open } = await setup();
    const extra: string[] = [];
    for (let i = 0; i < 4; i += 1) {
      const ch = await channel(app, owner, ws, `c${i}`);
      await join(app, alice, ch);
      extra.push(ch);
    }
    for (let i = 0; i < 30; i += 1) {
      await post(app, owner, open, `m${i}`);
      await post(app, owner, extra[i % 4]!, `x${i}`);
    }
    const spy = vi.spyOn(testDb.db, 'execute');
    const map = await loadChannelCounts(testDb.db, alice.id, { workspaceId: ws });
    expect(spy).toHaveBeenCalledTimes(1);
    spy.mockRestore();
    expect(map.get(open)!.unreadCount).toBe(30);
    expect(extra.reduce((n, ch) => n + map.get(ch)!.unreadCount, 0)).toBe(30);
  });

  it('別のワークスペースの数は、混ざらない', async () => {
    const { app, owner, alice, ws, open } = await setup();
    const ws2 = await newWorkspace(app, owner, 'B');
    await addMember(ws2, alice);
    const ch2 = await channel(app, owner, ws2, 'b-open');
    await join(app, alice, ch2);
    await post(app, owner, open, '1');
    await post(app, owner, ch2, '2');
    await post(app, owner, ch2, '3');
    const a = await counts(app, alice, ws);
    const b = await counts(app, alice, ws2);
    expect(a.get(open)!.unread).toBe(1);
    expect(a.has(ch2)).toBe(false);
    expect(b.get(ch2)!.unread).toBe(2);
    expect(b.has(open)).toBe(false);
  });
});

describe('POST /api/channels/:ch/read(FR-401)', () => {
  it('既読位置を更新し、未読数が減る。更新後の位置と数が返る', async () => {
    const { app, owner, alice, ws, open } = await setup();
    const m1 = await post(app, owner, open, '1');
    const m2 = await post(app, owner, open, '2');
    await post(app, owner, open, '3');
    const res = await markRead(app, alice, open, m2.id);
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json()).toEqual({ lastReadMessageId: m2.id, unreadCount: 1, mentionCount: 0 });
    expect(await position(open, alice)).toBe(m2.id);
    expect((await counts(app, alice, ws)).get(open)!.unread).toBe(1);
    void m1;
  });

  it('既読位置は、戻らない(小さい ID では、何もしない)。同じ位置の再送も、成功する', async () => {
    const { app, owner, alice, open } = await setup();
    const m1 = await post(app, owner, open, '1');
    const m2 = await post(app, owner, open, '2');
    await markRead(app, alice, open, m2.id);
    const back = await markRead(app, alice, open, m1.id);
    expect(back.statusCode).toBe(200);
    expect(back.json().lastReadMessageId).toBe(m2.id);
    expect(await position(open, alice)).toBe(m2.id);
    expect((await markRead(app, alice, open, m2.id)).statusCode).toBe(200);
  });

  it('このチャンネルの、トップレベルのメッセージ(削除済みを含む)の ID だけを受け付ける。ほかは 400 で、何も更新しない', async () => {
    const { app, owner, alice, ws, open } = await setup();
    const other = await channel(app, owner, ws, 'other');
    await join(app, alice, other);
    const root = await post(app, owner, open, '親');
    const rep = await reply(app, owner, root.id, '返信');
    const inOther = await post(app, owner, other, '別のチャンネル');
    await post(app, owner, open, 'あと');
    const before = await position(open, alice);

    for (const bad of [rep.id, inOther.id, root.id + 100000, 0, -1, 1.5, '1', null, undefined]) {
      const res = await markRead(app, alice, open, bad);
      expect(res.statusCode, String(bad)).toBe(400);
    }
    expect((await send(app, 'POST', alice, `/api/channels/${open}/read`, {})).statusCode).toBe(400);
    expect(
      (await send(app, 'POST', alice, `/api/channels/${open}/read`, { messageId: root.id, x: 1 }))
        .statusCode,
    ).toBe(400);
    expect(await position(open, alice)).toBe(before);
    expect((await counts(app, alice, ws)).get(open)!.unread).toBe(2);

    // 削除済みのトップレベルの ID は、受け付ける(行は残る)
    const gone = await post(app, owner, open, '消す');
    await send(app, 'DELETE', owner, `/api/messages/${gone.id}`);
    expect((await markRead(app, alice, open, gone.id)).statusCode).toBe(200);
    expect(await position(open, alice)).toBe(gone.id);
  });

  it('参加者でなければ 404、未ログインは 401。他の人・他のチャンネルの既読は、変わらない', async () => {
    const { app, owner, alice, bob, ws, open } = await setup();
    const secret = await channel(app, owner, ws, 'secret', 'private');
    const m = await post(app, owner, secret, 'ひみつ');
    expect((await markRead(app, bob, secret, m.id)).statusCode).toBe(404);
    expect((await markRead(app, undefined, secret, m.id)).statusCode).toBe(401);
    expect((await markRead(app, owner, '00000000-0000-4000-8000-000000000000', 1)).statusCode).toBe(
      404,
    );
    const o1 = await post(app, owner, open, '1');
    await post(app, owner, open, '2');
    await markRead(app, alice, open, o1.id);
    expect(await position(open, bob)).toBe(0);
    expect(await position(open, alice)).toBe(o1.id);
    expect((await counts(app, bob, ws)).get(open)!.unread).toBe(2);
  });

  it('メンションは、更新した位置までの、トップレベルのものだけを既読にする(位置より後・返信内のメンションは、そのまま)', async () => {
    const { app, owner, alice, ws, open } = await setup();
    const m1 = await post(app, owner, open, `1 @${alice.username}`);
    const m2 = await post(app, owner, open, `2 @${alice.username}`);
    await post(app, owner, open, `3 @${alice.username}`);
    const root = await post(app, owner, open, '親');
    await reply(app, owner, root.id, `返信 @${alice.username}`);
    expect((await counts(app, alice, ws)).get(open)!.mention).toBe(4);

    const res = await markRead(app, alice, open, m2.id);
    expect(res.json().mentionCount).toBe(2); // 3 つ目と、返信内のもの
    const rows = await testDb.db.select().from(mentions).where(eq(mentions.userId, alice.id));
    const readIds = rows
      .filter((r) => r.readAt !== null)
      .map((r) => r.messageId)
      .sort((a, b) => a - b);
    expect(readIds).toEqual([m1.id, m2.id]);
    // 古い ID で、もう一度送っても、増えない
    await markRead(app, alice, open, m1.id);
    expect((await counts(app, alice, ws)).get(open)!.mention).toBe(2);
  });

  it('別のチャンネルのメンションは、既読にならない', async () => {
    const { app, owner, alice, ws, open } = await setup();
    const other = await channel(app, owner, ws, 'other');
    await join(app, alice, other);
    const a = await post(app, owner, open, `a @${alice.username}`);
    await post(app, owner, other, `b @${alice.username}`);
    await markRead(app, alice, open, a.id);
    const result = await counts(app, alice, ws);
    expect(result.get(open)!.mention).toBe(0);
    expect(result.get(other)!.mention).toBe(1);
  });

  it('DM でも、同じ', async () => {
    const { app, owner, alice, ws } = await setup();
    const dm = (
      await send(app, 'POST', owner, `/api/workspaces/${ws}/dms`, { userId: alice.id })
    ).json().id as string;
    const m1 = await post(app, owner, dm, `1 @${alice.username}`);
    await post(app, owner, dm, '2');
    expect((await counts(app, alice, ws)).get(dm)).toEqual({ unread: 2, mention: 1 });
    const res = await markRead(app, alice, dm, m1.id);
    expect(res.json()).toEqual({ lastReadMessageId: m1.id, unreadCount: 1, mentionCount: 0 });
  });
});

describe('参加した時点の既読位置(設計書 §12 の決めること(7))', () => {
  it('パブリックへの参加・プライベートへの招待・DM・general への参加で、参加前の履歴は未読にならず、参加後の新着は未読になる', async () => {
    const { app, owner, alice, bob, ws } = await setup();
    const link = (
      await send(app, 'POST', owner, `/api/workspaces/${ws}/invitations`, { maxUses: 10 })
    ).json().token as string;
    const general = (
      await testDb.db
        .select()
        .from(channels)
        .where(and(eq(channels.workspaceId, ws), eq(channels.isDefault, true)))
    )[0]!.id;
    const open = await channel(app, owner, ws, 'history');
    const secret = await channel(app, owner, ws, 'secret', 'private');
    for (const ch of [general, open, secret]) {
      await post(app, owner, ch, '履歴 1');
      await post(app, owner, ch, '履歴 2');
    }

    // パブリックへの参加・プライベートへの招待
    await join(app, alice, open);
    await send(app, 'POST', owner, `/api/channels/${secret}/members`, { userId: alice.id });
    // 招待リンクでの参加(general)
    const newcomer = await createUser(app);
    expect((await send(app, 'POST', newcomer, `/api/invitations/${link}/accept`)).statusCode).toBe(
      200,
    );
    const aliceCounts = await counts(app, alice, ws);
    expect(aliceCounts.get(open)!.unread).toBe(0);
    expect(aliceCounts.get(secret)!.unread).toBe(0);
    const newcomerCounts = await counts(app, newcomer, ws);
    expect(newcomerCounts.get(general)!.unread).toBe(0);

    // 参加後の新着は、未読になる
    await post(app, owner, open, '新着');
    await post(app, owner, secret, '新着');
    await post(app, owner, general, '新着');
    expect((await counts(app, alice, ws)).get(open)!.unread).toBe(1);
    expect((await counts(app, alice, ws)).get(secret)!.unread).toBe(1);
    expect((await counts(app, newcomer, ws)).get(general)!.unread).toBe(1);

    // DM: 作成の時点の履歴はないが、あとの新着は、未読
    const dm = (
      await send(app, 'POST', alice, `/api/workspaces/${ws}/dms`, { userId: bob.id })
    ).json().id as string;
    expect(await position(dm, alice)).toBe(0);
    await post(app, alice, dm, 'こんにちは');
    expect((await counts(app, bob, ws)).get(dm)!.unread).toBe(1);
  });

  it('退出して、あとで参加し直すと、その間の履歴は、未読にならない。キック解除後の再参加も同じ', async () => {
    const { app, owner, alice, ws } = await setup();
    const open = await channel(app, owner, ws, 'again');
    await join(app, alice, open);
    await send(app, 'POST', alice, `/api/channels/${open}/leave`);
    await post(app, owner, open, '留守の間 1');
    await post(app, owner, open, '留守の間 2');
    await join(app, alice, open);
    expect((await counts(app, alice, ws)).get(open)!.unread).toBe(0);

    // キック → 解除 → 新しいリンクで再参加(general)
    const general = (
      await testDb.db
        .select()
        .from(channels)
        .where(and(eq(channels.workspaceId, ws), eq(channels.isDefault, true)))
    )[0]!.id;
    await post(app, owner, general, '前');
    await send(app, 'POST', owner, `/api/workspaces/${ws}/members/${alice.id}/kick`);
    await post(app, owner, general, '留守の間');
    await send(app, 'DELETE', owner, `/api/workspaces/${ws}/kicked/${alice.id}`);
    const link = (
      await send(app, 'POST', owner, `/api/workspaces/${ws}/invitations`, { maxUses: 10 })
    ).json().token as string;
    expect((await send(app, 'POST', alice, `/api/invitations/${link}/accept`)).statusCode).toBe(
      200,
    );
    expect((await counts(app, alice, ws)).get(general)!.unread).toBe(0);
    await post(app, owner, general, '戻ったあと');
    expect((await counts(app, alice, ws)).get(general)!.unread).toBe(1);
  });

  it('ワークスペースの作成者の general も、履歴がなく、0 から始まる', async () => {
    const app = makeApp();
    const owner = await createUser(app);
    const ws = await newWorkspace(app, owner);
    const result = await counts(app, owner, ws);
    expect([...result.values()]).toEqual([{ unread: 0, mention: 0 }]);
  });

  it('ChannelMember を作る処理は、1 つの関数にまとまっている(ほかの場所で、直接、挿入していない)', () => {
    const root = path.resolve(__dirname, '..');
    const offenders: string[] = [];
    const walk = (dir: string) => {
      for (const name of readdirSync(dir)) {
        const full = path.join(dir, name);
        if (statSync(full).isDirectory()) walk(full);
        else if (full.endsWith('.ts') && !full.endsWith('.test.ts')) {
          if (/insert\(\s*channelMembers\s*\)/.test(readFileSync(full, 'utf8'))) {
            offenders.push(path.relative(root, full));
          }
        }
      }
    };
    walk(root);
    expect(offenders).toEqual([]);
  });
});

describe('WebSocket: read:updated(FR-401)', () => {
  async function setupWs() {
    const config = loadConfig({ ALLOWED_ORIGIN: ORIGIN });
    const app = buildApp({ config, db: testDb.db, storage, logger: false });
    apps.push(app);
    await app.listen({ port: 0, host: '127.0.0.1' });
    const url = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`;
    const owner = await createUser(app);
    const alice = await createUser(app);
    const bob = await createUser(app);
    const ws = await newWorkspace(app, owner);
    await addMember(ws, alice);
    await addMember(ws, bob);
    const open = await channel(app, owner, ws, 'open');
    await join(app, alice, open);
    await join(app, bob, open);
    const connect = (user: TestUser) => {
      const socket = connectIo(url, {
        transports: ['websocket'],
        extraHeaders: { origin: ORIGIN, cookie: `${SESSION_COOKIE_NAME}=${user.token}` },
        reconnection: false,
        forceNew: true,
      });
      sockets.push(socket);
      const all: { name: string; payload: unknown }[] = [];
      socket.onAny((name: string, payload: unknown) => all.push({ name, payload }));
      return new Promise<{ of: (n: string) => unknown[] }>((resolve, reject) => {
        socket.once('connect', () =>
          resolve({ of: (n) => all.filter((e) => e.name === n).map((e) => e.payload) }),
        );
        socket.once('connect_error', reject);
      });
    };
    return { app, owner, alice, bob, ws, open, connect };
  }
  const settle = () => new Promise((resolve) => setTimeout(resolve, 300));

  it('自分の全ソケット(別のタブも)にだけ、更新後の位置と数つきで届く。他の人には届かない。変化がなければ、送らない', async () => {
    const { app, owner, alice, bob, ws, open, connect } = await setupWs();
    const aliceRec = await connect(alice);
    const aliceTab = await connect(alice);
    const bobRec = await connect(bob);
    const m1 = await post(app, owner, open, `1 @${alice.username}`);
    const m2 = await post(app, owner, open, '2');
    await post(app, owner, open, '3');

    await markRead(app, alice, open, m2.id);
    const expected = {
      kind: 'channel',
      channelId: open,
      workspaceId: ws,
      lastReadMessageId: m2.id,
      unreadCount: 1,
      mentionCount: 0,
    };
    await vi.waitFor(() => expect(aliceRec.of('read:updated')).toEqual([expected]));
    await vi.waitFor(() => expect(aliceTab.of('read:updated')).toEqual([expected]));
    await settle();
    expect(bobRec.of('read:updated')).toEqual([]);

    // 戻る・同じ位置は、変化がないので、送らない
    await markRead(app, alice, open, m1.id);
    await markRead(app, alice, open, m2.id);
    await settle();
    expect(aliceRec.of('read:updated')).toHaveLength(1);
  });
});
