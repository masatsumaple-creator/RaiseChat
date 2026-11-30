import { and, eq } from 'drizzle-orm';
import type { FastifyInstance, LightMyRequestResponse } from 'fastify';
import type { AddressInfo } from 'node:net';
import { io as connectIo, type Socket as ClientSocket } from 'socket.io-client';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { buildApp } from '../app';
import { loadConfig } from '../config';
import { memberships, mentions, threadMembers } from '../db/schema';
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
  const username = `thr_user_${counter}`;
  const res = await app.inject({
    method: 'POST',
    url: '/api/auth/register',
    headers: { origin: ORIGIN },
    payload: { username, password: PASSWORD },
    remoteAddress: `10.250.${Math.floor(counter / 250)}.${counter % 250}`,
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

async function channel(app: FastifyInstance, user: TestUser, ws: string, name: string) {
  const res = await send(app, 'POST', user, `/api/workspaces/${ws}/channels`, {
    name,
    type: 'public',
  });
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
const readThread = (
  app: FastifyInstance,
  user: TestUser | undefined,
  root: number,
  messageId: unknown,
) => send(app, 'POST', user, `/api/messages/${root}/thread/read`, { messageId });

interface Thread {
  rootId: number;
  channelId: string;
  channelType: string;
  channelName: string | null;
  peerName: string | null;
  rootBody: string | null;
  rootAuthor: { id: string } | null;
  replyCount: number;
  unreadCount: number;
  lastReplyId: number | null;
}
async function threads(app: FastifyInstance, user: TestUser, ws: string) {
  const res = await send(app, 'GET', user, `/api/workspaces/${ws}/threads`);
  expect(res.statusCode, res.body).toBe(200);
  return res.json() as Thread[];
}
async function channelCounts(app: FastifyInstance, user: TestUser, ws: string, ch: string) {
  const res = await send(app, 'GET', user, `/api/workspaces/${ws}/channels`);
  const found = (
    res.json() as Array<{ id: string; unreadCount: number; mentionCount: number }>
  ).find((c) => c.id === ch)!;
  return { unread: found.unreadCount, mention: found.mentionCount };
}
async function threadPosition(root: number, user: TestUser) {
  const [row] = await testDb.db
    .select({ p: threadMembers.lastReadMessageId })
    .from(threadMembers)
    .where(and(eq(threadMembers.rootMessageId, root), eq(threadMembers.userId, user.id)));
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

describe('スレッドの未読(FR-401。設計書 §9 #13)', () => {
  it('参加しているスレッドだけに、未読が出る。参加していないスレッドの返信は、出ない', async () => {
    const { app, owner, alice, bob, ws, open } = await setup();
    const root = await post(app, owner, open, '親');
    await reply(app, alice, root.id, '返信 1');
    await reply(app, alice, root.id, '返信 2');
    // owner(親の投稿者)と alice(返信した人)は参加者。bob は、参加していない
    const ownerThreads = await threads(app, owner, ws);
    expect(ownerThreads).toHaveLength(1);
    expect(ownerThreads[0]).toMatchObject({ rootId: root.id, replyCount: 2, unreadCount: 2 });
    expect(await threads(app, bob, ws)).toEqual([]);
  });

  it('返信の投稿者本人には、未読が出ない。親の投稿者は、最初の返信で参加者になり、未読が出る', async () => {
    const { app, owner, alice, ws, open } = await setup();
    const root = await post(app, owner, open, '親');
    expect(await threads(app, owner, ws)).toEqual([]); // 返信がないうちは、参加者ではない
    const r1 = await reply(app, alice, root.id, '返信');
    const aliceThreads = await threads(app, alice, ws);
    expect(aliceThreads[0]).toMatchObject({ rootId: root.id, unreadCount: 0 });
    expect(await threadPosition(root.id, alice)).toBe(r1.id); // 自分が投稿した返信まで、既読
    const ownerThreads = await threads(app, owner, ws);
    expect(ownerThreads[0]).toMatchObject({ rootId: root.id, unreadCount: 1 });
    expect(await threadPosition(root.id, owner)).toBe(0);
  });

  it('返信を投稿すると、自分の既読位置が、その返信まで進む(戻らない)', async () => {
    const { app, owner, alice, open } = await setup();
    const root = await post(app, owner, open, '親');
    await reply(app, alice, root.id, '1');
    const r2 = await reply(app, owner, root.id, '2'); // owner の投稿: 自分の位置は r2 まで
    expect(await threadPosition(root.id, owner)).toBe(r2.id);
    const r3 = await reply(app, alice, root.id, '3');
    expect(await threadPosition(root.id, alice)).toBe(r3.id);
    expect(await threadPosition(root.id, owner)).toBe(r2.id); // 他の人の返信では、進まない
  });

  it('スレッドの返信は、チャンネルの未読数を増やさない', async () => {
    const { app, owner, alice, ws, open } = await setup();
    const root = await post(app, owner, open, '親');
    expect(await channelCounts(app, alice, ws, open)).toEqual({ unread: 1, mention: 0 });
    await reply(app, owner, root.id, '返信 1');
    await reply(app, owner, root.id, '返信 2');
    expect(await channelCounts(app, alice, ws, open)).toEqual({ unread: 1, mention: 0 });
  });

  it('スレッドを開く(既読にする)と、そのスレッドの未読が 0 になり、他のスレッドは変わらない。既読位置は、戻らない', async () => {
    const { app, owner, alice, ws, open } = await setup();
    const a = await post(app, owner, open, 'スレッド A');
    const b = await post(app, owner, open, 'スレッド B');
    const a1 = await reply(app, alice, a.id, 'A-1');
    const a2 = await reply(app, alice, a.id, 'A-2');
    await reply(app, alice, b.id, 'B-1');
    const before = await threads(app, owner, ws);
    expect(before.map((t) => [t.rootId, t.unreadCount])).toEqual([
      [b.id, 1],
      [a.id, 2],
    ]);

    const res = await readThread(app, owner, a.id, a2.id);
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json()).toEqual({ lastReadMessageId: a2.id, unreadCount: 0, mentionCount: 0 });
    const after = await threads(app, owner, ws);
    expect(after.map((t) => [t.rootId, t.unreadCount])).toEqual([
      [b.id, 1],
      [a.id, 0],
    ]);

    // 戻らない(小さい ID では、何もしない)
    const back = await readThread(app, owner, a.id, a1.id);
    expect(back.statusCode).toBe(200);
    expect(back.json().lastReadMessageId).toBe(a2.id);
    expect(await threadPosition(a.id, owner)).toBe(a2.id);
  });

  it('削除済みの返信は、数えない。親が削除済みでも、返信が残っていれば、一覧に出る(本文・投稿者は null)', async () => {
    const { app, owner, alice, ws, open } = await setup();
    const root = await post(app, owner, open, '親');
    const r1 = await reply(app, alice, root.id, '消す');
    await reply(app, alice, root.id, '残る');
    await send(app, 'DELETE', alice, `/api/messages/${r1.id}`);
    expect((await threads(app, owner, ws))[0]).toMatchObject({ replyCount: 1, unreadCount: 1 });
    await send(app, 'DELETE', owner, `/api/messages/${root.id}`);
    const [t] = await threads(app, owner, ws);
    expect(t).toMatchObject({ rootId: root.id, rootBody: null, rootAuthor: null, unreadCount: 1 });
  });

  it('自分以外の、投稿者が違う、複数の返信を、未読として数える。自分の返信は、数えない', async () => {
    const { app, owner, alice, bob, ws, open } = await setup();
    const root = await post(app, owner, open, '親');
    // 自分の返信を先に投稿する(自分の返信までは、既読になる。あとの、他の人の返信が、未読)
    await reply(app, owner, root.id, '自分');
    await reply(app, alice, root.id, 'a');
    await reply(app, bob, root.id, 'b');
    const [t] = await threads(app, owner, ws);
    expect(t!.unreadCount).toBe(2);
  });

  it('ワークスペースを跨いで、混ざらない', async () => {
    const { app, owner, alice, ws, open } = await setup();
    const ws2 = await newWorkspace(app, owner, 'B');
    await addMember(ws2, alice);
    const open2 = await channel(app, owner, ws2, 'b-open');
    await join(app, alice, open2);
    const r1 = await post(app, owner, open, '親 1');
    const r2 = await post(app, owner, open2, '親 2');
    await reply(app, alice, r1.id, 'x');
    await reply(app, alice, r2.id, 'y');
    await reply(app, alice, r2.id, 'z');
    expect((await threads(app, owner, ws)).map((t) => [t.rootId, t.unreadCount])).toEqual([
      [r1.id, 1],
    ]);
    expect((await threads(app, owner, ws2)).map((t) => [t.rootId, t.unreadCount])).toEqual([
      [r2.id, 2],
    ]);
  });
});

describe('スレッド内のメンション(FR-402)', () => {
  it('スレッドに参加していなくても、返信内のメンションは、チャンネルのメンション数に入り、スレッドを開くと消える', async () => {
    const { app, owner, alice, bob, ws, open } = await setup();
    const root = await post(app, owner, open, '親');
    const r = await reply(app, alice, root.id, `返信 @${bob.username}`);
    // bob は、スレッドの参加者ではない
    expect(await threads(app, bob, ws)).toEqual([]);
    expect(await channelCounts(app, bob, ws, open)).toEqual({ unread: 1, mention: 1 });

    const res = await readThread(app, bob, root.id, r.id);
    expect(res.statusCode, res.body).toBe(200);
    // ThreadMember ではないので、位置は null。メンションは、既読になる
    expect(res.json()).toEqual({ lastReadMessageId: null, unreadCount: 0, mentionCount: 0 });
    expect(await threadPosition(root.id, bob)).toBeUndefined();
    expect(await channelCounts(app, bob, ws, open)).toEqual({ unread: 1, mention: 0 });
  });

  it('参加しているスレッドでは、位置の更新と、メンションの既読が、いっしょに行われる。ほかのスレッド・ほかの人は、変わらない', async () => {
    const { app, owner, alice, bob, ws, open } = await setup();
    const a = await post(app, owner, open, 'A');
    const b = await post(app, owner, open, 'B');
    await reply(app, alice, a.id, `a1 @${owner.username}`);
    const a2 = await reply(app, bob, a.id, `a2 @${owner.username} @${alice.username}`);
    await reply(app, alice, b.id, `b1 @${owner.username}`);
    expect((await channelCounts(app, owner, ws, open)).mention).toBe(3);

    const res = await readThread(app, owner, a.id, a2.id);
    expect(res.json()).toEqual({ lastReadMessageId: a2.id, unreadCount: 0, mentionCount: 1 });
    // alice のメンション(a2 内)は、そのまま
    const aliceRows = await testDb.db.select().from(mentions).where(eq(mentions.userId, alice.id));
    expect(aliceRows.every((m) => m.readAt === null)).toBe(true);
    expect((await channelCounts(app, alice, ws, open)).mention).toBe(1);
  });
});

describe('POST /api/messages/:id/thread/read の検証', () => {
  it('そのスレッドの返信(削除済みを含む)の ID だけを受け付ける。ほかは 400 で、何も更新しない', async () => {
    const { app, owner, alice, ws, open } = await setup();
    const a = await post(app, owner, open, 'A');
    const b = await post(app, owner, open, 'B');
    const a1 = await reply(app, alice, a.id, 'a1');
    const b1 = await reply(app, alice, b.id, 'b1');
    const top = await post(app, owner, open, '別のトップレベル');
    for (const bad of [b1.id, a.id, top.id, a1.id + 100000, 0, -1, 1.5, '1', null, undefined]) {
      const res = await readThread(app, owner, a.id, bad);
      expect(res.statusCode, String(bad)).toBe(400);
    }
    expect(await threadPosition(a.id, owner)).toBe(0);
    expect((await threads(app, owner, ws)).find((t) => t.rootId === a.id)!.unreadCount).toBe(1);

    // 削除済みの返信の ID は、受け付ける
    await send(app, 'DELETE', alice, `/api/messages/${a1.id}`);
    expect((await readThread(app, owner, a.id, a1.id)).statusCode).toBe(200);
    // 返信を、親として指定すると、400
    const r = await readThread(app, owner, a1.id, a1.id);
    expect(r.statusCode).toBe(400);
  });

  it('チャンネルの参加者でなければ 404、未ログインは 401', async () => {
    const { app, owner, alice, bob, ws } = await setup();
    const secret = (
      await send(app, 'POST', owner, `/api/workspaces/${ws}/channels`, {
        name: 's',
        type: 'private',
      })
    ).json().id as string;
    const root = await post(app, owner, secret, '親');
    const r = await reply(app, owner, root.id, '返信');
    expect((await readThread(app, bob, root.id, r.id)).statusCode).toBe(404);
    expect((await readThread(app, undefined, root.id, r.id)).statusCode).toBe(401);
    void alice;
  });
});

describe('GET /api/workspaces/:ws/threads', () => {
  it('最新の返信が新しい順に並ぶ。チャンネル・DM の情報つき(DM は相手の名前)', async () => {
    const { app, owner, alice, ws, open } = await setup();
    const dm = (
      await send(app, 'POST', owner, `/api/workspaces/${ws}/dms`, { userId: alice.id })
    ).json().id as string;
    const a = await post(app, owner, open, 'チャンネルのスレッド');
    const d = await post(app, owner, dm, 'DM のスレッド');
    await reply(app, alice, a.id, '1');
    await reply(app, alice, d.id, '2');
    await reply(app, alice, a.id, '3'); // a が、最新になる
    const list = await threads(app, owner, ws);
    expect(list.map((t) => t.rootId)).toEqual([a.id, d.id]);
    expect(list[0]).toMatchObject({
      channelId: open,
      channelType: 'public',
      channelName: 'open',
      peerName: null,
      rootBody: 'チャンネルのスレッド',
      rootAuthor: { id: owner.id },
      replyCount: 2,
    });
    expect(list[1]).toMatchObject({
      channelType: 'dm',
      channelName: null,
      peerName: alice.username,
    });
  });

  it('チャンネルを退出すると、そのチャンネルのスレッドは、出なくなる。キックされると 403', async () => {
    const { app, owner, alice, ws, open } = await setup();
    const root = await post(app, owner, open, '親');
    await reply(app, owner, root.id, '返信');
    expect(await threads(app, alice, ws)).toEqual([]);
    const r = await reply(app, alice, root.id, 'alice の返信');
    expect((await threads(app, alice, ws)).map((t) => t.rootId)).toEqual([root.id]);
    await send(app, 'POST', alice, `/api/channels/${open}/leave`);
    expect(await threads(app, alice, ws)).toEqual([]);
    void r;
    await send(app, 'POST', owner, `/api/workspaces/${ws}/members/${alice.id}/kick`);
    expect((await send(app, 'GET', alice, `/api/workspaces/${ws}/threads`)).statusCode).toBe(403);
  });

  it('所属していない人は 404、未ログインは 401', async () => {
    const { app, ws } = await setup();
    const stranger = await createUser(app);
    expect((await send(app, 'GET', stranger, `/api/workspaces/${ws}/threads`)).statusCode).toBe(
      404,
    );
    expect((await send(app, 'GET', undefined, `/api/workspaces/${ws}/threads`)).statusCode).toBe(
      401,
    );
  });
});

describe('WebSocket: read:updated(スレッド)', () => {
  async function setupWs() {
    const config = loadConfig({ ALLOWED_ORIGIN: ORIGIN });
    const app = buildApp({ config, db: testDb.db, storage, logger: false });
    apps.push(app);
    await app.listen({ port: 0, host: '127.0.0.1' });
    const url = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`;
    const owner = await createUser(app);
    const alice = await createUser(app);
    const ws = await newWorkspace(app, owner);
    await addMember(ws, alice);
    const open = await channel(app, owner, ws, 'open');
    await join(app, alice, open);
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
    return { app, owner, alice, ws, open, connect };
  }
  const settle = () => new Promise((resolve) => setTimeout(resolve, 300));

  it('自分の全ソケットにだけ届く。変化がなければ、送らない', async () => {
    const { app, owner, alice, ws, open, connect } = await setupWs();
    const ownerRec = await connect(owner);
    const ownerTab = await connect(owner);
    const aliceRec = await connect(alice);
    const root = await post(app, owner, open, '親');
    const r = await reply(app, alice, root.id, '返信');

    await readThread(app, owner, root.id, r.id);
    const expected = {
      kind: 'thread',
      rootId: root.id,
      channelId: open,
      workspaceId: ws,
      lastReadMessageId: r.id,
      unreadCount: 0,
      mentionCount: 0,
    };
    await vi.waitFor(() => expect(ownerRec.of('read:updated')).toEqual([expected]));
    await vi.waitFor(() => expect(ownerTab.of('read:updated')).toEqual([expected]));
    await settle();
    expect(aliceRec.of('read:updated')).toEqual([]);

    await readThread(app, owner, root.id, r.id); // 同じ位置: 変化なし
    await settle();
    expect(ownerRec.of('read:updated')).toHaveLength(1);
  });
});
