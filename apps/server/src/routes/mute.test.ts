import { and, eq } from 'drizzle-orm';
import type { FastifyInstance, LightMyRequestResponse } from 'fastify';
import type { AddressInfo } from 'node:net';
import { io as connectIo, type Socket as ClientSocket } from 'socket.io-client';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { buildApp } from '../app';
import { loadConfig } from '../config';
import { channelMembers, channels, memberships } from '../db/schema';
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
  const username = `mut_user_${counter}`;
  const res = await app.inject({
    method: 'POST',
    url: '/api/auth/register',
    headers: { origin: ORIGIN },
    payload: { username, password: PASSWORD },
    remoteAddress: `10.202.${Math.floor(counter / 250)}.${counter % 250}`,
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
const mute = (app: FastifyInstance, user: TestUser | undefined, ch: string, body: unknown) =>
  send(app, 'PATCH', user, `/api/channels/${ch}/me`, body);

interface Listed {
  id: string;
  muted: boolean;
  unreadCount: number;
  mentionCount: number;
}
async function listed(app: FastifyInstance, user: TestUser, ws: string) {
  const res = await send(app, 'GET', user, `/api/workspaces/${ws}/channels`);
  expect(res.statusCode).toBe(200);
  return new Map((res.json() as Listed[]).map((c) => [c.id, c]));
}
async function badge(app: FastifyInstance, user: TestUser, ws: string) {
  const res = await send(app, 'GET', user, '/api/workspaces');
  const w = (res.json() as Array<{ id: string; mentionCount: number; hasUnread: boolean }>).find(
    (x) => x.id === ws,
  )!;
  return { mention: w.mentionCount, unread: w.hasUnread };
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
  const other = await channel(app, owner, ws, 'other');
  for (const ch of [open, other]) {
    await join(app, alice, ch);
    await join(app, bob, ch);
  }
  return { app, owner, alice, bob, ws, open, other };
}

describe('PATCH /api/channels/:ch/me(ミュートの設定・解除。FR-403)', () => {
  it('設定・解除できる(冪等)。一覧に muted が出る。ミュート中でも、未読数・メンション数は、実際の数', async () => {
    const { app, owner, alice, ws, open } = await setup();
    await post(app, owner, open, `あ @${alice.username}`);
    await post(app, owner, open, 'い');

    expect((await listed(app, alice, ws)).get(open)).toMatchObject({ muted: false });
    const on = await mute(app, alice, open, { muted: true });
    expect(on.statusCode, on.body).toBe(200);
    expect(on.json()).toEqual({ muted: true });
    // 同じ設定を、もう一度: 成功
    expect((await mute(app, alice, open, { muted: true })).json()).toEqual({ muted: true });
    expect((await listed(app, alice, ws)).get(open)).toMatchObject({
      muted: true,
      unreadCount: 2,
      mentionCount: 1,
    });

    expect((await mute(app, alice, open, { muted: false })).json()).toEqual({ muted: false });
    expect((await mute(app, alice, open, { muted: false })).json()).toEqual({ muted: false });
    expect((await listed(app, alice, ws)).get(open)).toMatchObject({
      muted: false,
      unreadCount: 2,
      mentionCount: 1,
    });
  });

  it('既定チャンネル(general)・DM にも、設定できる', async () => {
    const { app, owner, alice, ws } = await setup();
    const general = (
      await testDb.db
        .select()
        .from(channels)
        .where(and(eq(channels.workspaceId, ws), eq(channels.isDefault, true)))
    )[0]!.id;
    await join(app, alice, general);
    const dm = (
      await send(app, 'POST', owner, `/api/workspaces/${ws}/dms`, { userId: alice.id })
    ).json().id as string;
    for (const ch of [general, dm]) {
      expect((await mute(app, alice, ch, { muted: true })).statusCode).toBe(200);
    }
    const map = await listed(app, alice, ws);
    expect(map.get(general)!.muted).toBe(true);
    expect(map.get(dm)!.muted).toBe(true);
  });

  it('参加者でなければ 404、未ログインは 401、存在しない・形式違いのチャンネルは 404', async () => {
    const { app, owner, alice, ws, open } = await setup();
    const secret = (
      await send(app, 'POST', owner, `/api/workspaces/${ws}/channels`, {
        name: 's',
        type: 'private',
      })
    ).json().id as string;
    expect((await mute(app, alice, secret, { muted: true })).statusCode).toBe(404);
    expect((await mute(app, undefined, open, { muted: true })).statusCode).toBe(401);
    expect(
      (await mute(app, alice, '00000000-0000-4000-8000-000000000000', { muted: true })).statusCode,
    ).toBe(404);
    expect((await mute(app, alice, 'not-a-uuid', { muted: true })).statusCode).toBe(404);
  });

  it('不正な本文は 400(欠けている・真偽値でない・余分な項目・空)。何も変わらない', async () => {
    const { app, alice, ws, open } = await setup();
    for (const body of [
      {},
      { muted: 'true' },
      { muted: 1 },
      { muted: null },
      { muted: true, x: 1 },
    ]) {
      const res = await mute(app, alice, open, body);
      expect(res.statusCode, JSON.stringify(body)).toBe(400);
    }
    expect((await listed(app, alice, ws)).get(open)!.muted).toBe(false);
  });

  it('Origin がないと 403(CSRF 対策)', async () => {
    const { app, alice, open } = await setup();
    const res = await app.inject({
      method: 'PATCH',
      url: `/api/channels/${open}/me`,
      cookies: { [SESSION_COOKIE_NAME]: alice.token },
      payload: { muted: true },
    });
    expect(res.statusCode).toBe(403);
  });

  it('そのユーザーだけの設定: 他の参加者・他のチャンネル・他のワークスペースには、影響しない', async () => {
    const { app, owner, alice, bob, ws, open, other } = await setup();
    const ws2 = await newWorkspace(app, owner, 'B');
    await addMember(ws2, alice);
    const open2 = await channel(app, owner, ws2, 'b-open');
    await join(app, alice, open2);

    await mute(app, alice, open, { muted: true });
    const aliceMap = await listed(app, alice, ws);
    expect(aliceMap.get(open)!.muted).toBe(true);
    expect(aliceMap.get(other)!.muted).toBe(false);
    expect((await listed(app, bob, ws)).get(open)!.muted).toBe(false);
    expect((await listed(app, owner, ws)).get(open)!.muted).toBe(false);
    expect((await listed(app, alice, ws2)).get(open2)!.muted).toBe(false);
  });

  it('参加し直すと、ミュートは引き継がれない(新しい参加の行は、ミュートなし)。退出したあとは、404', async () => {
    const { app, alice, ws, open } = await setup();
    await mute(app, alice, open, { muted: true });
    await send(app, 'POST', alice, `/api/channels/${open}/leave`);
    expect((await mute(app, alice, open, { muted: false })).statusCode).toBe(404);
    await join(app, alice, open);
    expect((await listed(app, alice, ws)).get(open)!.muted).toBe(false);
  });

  it('キックされたあとは、アクセスできない(ミュートの行は、消える)。解除して再参加しても、ミュートは戻らない', async () => {
    const { app, owner, alice, ws, open } = await setup();
    await mute(app, alice, open, { muted: true });
    expect(
      (await send(app, 'POST', owner, `/api/workspaces/${ws}/members/${alice.id}/kick`)).statusCode,
    ).toBe(204);
    expect((await mute(app, alice, open, { muted: false })).statusCode).toBe(404);
    expect((await send(app, 'GET', alice, `/api/workspaces/${ws}/channels`)).statusCode).toBe(403);
    expect(
      await testDb.db
        .select()
        .from(channelMembers)
        .where(and(eq(channelMembers.channelId, open), eq(channelMembers.userId, alice.id))),
    ).toEqual([]);
  });
});

describe('ミュートと、ワークスペース横断のバッジ(FR-207)', () => {
  it('ミュート中のチャンネルの、未読のメッセージは、hasUnread に含まれない。解除すると、含まれる', async () => {
    const { app, owner, alice, ws, open } = await setup();
    await mute(app, alice, open, { muted: true });
    await post(app, owner, open, '未読の投稿');
    expect(await badge(app, alice, ws)).toEqual({ mention: 0, unread: false });
    await mute(app, alice, open, { muted: false });
    expect(await badge(app, alice, ws)).toEqual({ mention: 0, unread: true });
  });

  it('ミュートしていない別のチャンネルの未読は、含まれる(ミュートは、そのチャンネルだけ)', async () => {
    const { app, owner, alice, ws, open, other } = await setup();
    await mute(app, alice, open, { muted: true });
    await post(app, owner, open, 'ミュート中');
    expect((await badge(app, alice, ws)).unread).toBe(false);
    await post(app, owner, other, 'ミュートしていない');
    expect((await badge(app, alice, ws)).unread).toBe(true);
  });

  it('ミュート中のチャンネルのスレッドの、未読の返信も、含まれない。解除すると、含まれる', async () => {
    const { app, owner, alice, ws, open } = await setup();
    const root = await post(app, alice, open, '自分の親');
    await mute(app, alice, open, { muted: true });
    await reply(app, owner, root.id, '他の人の返信');
    expect(await badge(app, alice, ws)).toEqual({ mention: 0, unread: false });
    await mute(app, alice, open, { muted: false });
    expect(await badge(app, alice, ws)).toEqual({ mention: 0, unread: true });
  });

  it('メンション数は、ミュート中も含まれる(トップレベルも、スレッドの返信内も)', async () => {
    const { app, owner, alice, ws, open } = await setup();
    await mute(app, alice, open, { muted: true });
    const root = await post(app, owner, open, `親 @${alice.username}`);
    await reply(app, owner, root.id, `返信 @${alice.username}`);
    expect(await badge(app, alice, ws)).toEqual({ mention: 2, unread: false });
    // 一覧でも、メンション数は、実際の数
    expect((await listed(app, alice, ws)).get(open)).toMatchObject({
      muted: true,
      mentionCount: 2,
    });
  });

  it('ほかの人の hasUnread には、影響しない', async () => {
    const { app, owner, alice, bob, ws, open } = await setup();
    await mute(app, alice, open, { muted: true });
    await post(app, owner, open, '投稿');
    expect((await badge(app, bob, ws)).unread).toBe(true);
    expect((await badge(app, alice, ws)).unread).toBe(false);
  });
});

describe('スレッドの一覧のミュートの状態(FR-403)', () => {
  it('各スレッドに、チャンネルの muted が付く(ミュート中のチャンネルのスレッドは true。ほかは false)', async () => {
    const { app, owner, alice, ws, open, other } = await setup();
    const a = await post(app, alice, open, '親 A');
    const b = await post(app, alice, other, '親 B');
    await reply(app, owner, a.id, 'a');
    await reply(app, owner, b.id, 'b');
    await mute(app, alice, open, { muted: true });
    const res = await send(app, 'GET', alice, `/api/workspaces/${ws}/threads`);
    const byRoot = new Map(
      (res.json() as Array<{ rootId: number; channelMuted: boolean; unreadCount: number }>).map(
        (t) => [t.rootId, t],
      ),
    );
    expect(byRoot.get(a.id)).toMatchObject({ channelMuted: true, unreadCount: 1 });
    expect(byRoot.get(b.id)).toMatchObject({ channelMuted: false, unreadCount: 1 });
  });
});

describe('WebSocket: channel:muted(FR-403)', () => {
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

  it('自分の全ソケット(別のタブも)にだけ届く。他の人には届かない。変わらない(冪等)ときは、送らない', async () => {
    const { app, owner, alice, ws, open, connect } = await setupWs();
    const aliceRec = await connect(alice);
    const aliceTab = await connect(alice);
    const ownerRec = await connect(owner);

    await mute(app, alice, open, { muted: true });
    const expected = { channelId: open, workspaceId: ws, muted: true };
    await vi.waitFor(() => expect(aliceRec.of('channel:muted')).toEqual([expected]));
    await vi.waitFor(() => expect(aliceTab.of('channel:muted')).toEqual([expected]));
    await settle();
    expect(ownerRec.of('channel:muted')).toEqual([]);

    await mute(app, alice, open, { muted: true }); // 変わらない
    await settle();
    expect(aliceRec.of('channel:muted')).toHaveLength(1);

    await mute(app, alice, open, { muted: false });
    await vi.waitFor(() => expect(aliceRec.of('channel:muted')).toHaveLength(2));
    expect(aliceRec.of('channel:muted')[1]).toEqual({ ...expected, muted: false });
  });
});
