import { eq } from 'drizzle-orm';
import type { FastifyInstance, LightMyRequestResponse } from 'fastify';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { buildApp } from '../app';
import { loadConfig } from '../config';
import { memberships } from '../db/schema';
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
  const username = `bdg_user_${counter}`;
  const res = await app.inject({
    method: 'POST',
    url: '/api/auth/register',
    headers: { origin: ORIGIN },
    payload: { username, password: PASSWORD },
    remoteAddress: `10.251.${Math.floor(counter / 250)}.${counter % 250}`,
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

async function newWorkspace(app: FastifyInstance, owner: TestUser, name: string) {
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

interface Summary {
  id: string;
  name: string;
  role: string;
  mentionCount: number;
  hasUnread: boolean;
}
async function summaries(app: FastifyInstance, user: TestUser) {
  const res = await send(app, 'GET', user, '/api/workspaces');
  expect(res.statusCode, res.body).toBe(200);
  return res.json() as Summary[];
}
const badge = (list: Summary[], ws: string) => {
  const s = list.find((w) => w.id === ws);
  return s && { mention: s.mentionCount, unread: s.hasUnread };
};

/** 3 つのワークスペース(それぞれに、チャンネルがあり、alice は、すべてに参加)。投稿する人は、owner */
async function setup() {
  const app = makeApp();
  const owner = await createUser(app);
  const alice = await createUser(app);
  const spaces: Array<{ ws: string; open: string }> = [];
  for (const name of ['一つ目', '二つ目', '三つ目']) {
    const ws = await newWorkspace(app, owner, name);
    await addMember(ws, alice);
    const open = await channel(app, owner, ws, 'open');
    await join(app, alice, open);
    spaces.push({ ws, open });
  }
  return { app, owner, alice, spaces };
}

describe('GET /api/workspaces のバッジ(FR-207)', () => {
  it('何もなければ、メンション 0・未読なし。一覧の並びと、role は、これまでどおり', async () => {
    const { app, alice, spaces } = await setup();
    const list = await summaries(app, alice);
    expect(list.map((w) => w.id)).toEqual(spaces.map((s) => s.ws));
    expect(list.every((w) => w.mentionCount === 0 && w.hasUnread === false)).toBe(true);
    expect(list.map((w) => w.role)).toEqual(['member', 'member', 'member']);
  });

  it('他のワークスペースの未読・メンションが、それぞれのワークスペースの数に入り、混ざらない', async () => {
    const { app, owner, alice, spaces } = await setup();
    const [a, b, c] = spaces as [(typeof spaces)[0], (typeof spaces)[0], (typeof spaces)[0]];
    await post(app, owner, a.open, '一つ目の投稿');
    await post(app, owner, b.open, `二つ目 @${alice.username}`);
    await post(app, owner, b.open, `二つ目 @${alice.username} もう一度`);
    const list = await summaries(app, alice);
    expect(badge(list, a.ws)).toEqual({ mention: 0, unread: true });
    expect(badge(list, b.ws)).toEqual({ mention: 2, unread: true });
    expect(badge(list, c.ws)).toEqual({ mention: 0, unread: false });
  });

  it('自分の投稿は、未読にしない。削除済みのメッセージは、数えない', async () => {
    const { app, owner, alice, spaces } = await setup();
    const [a, b] = spaces as [(typeof spaces)[0], (typeof spaces)[0]];
    await post(app, alice, a.open, '自分の投稿');
    expect(badge(await summaries(app, alice), a.ws)).toEqual({ mention: 0, unread: false });
    const gone = await post(app, owner, b.open, `消す @${alice.username}`);
    expect(badge(await summaries(app, alice), b.ws)).toEqual({ mention: 1, unread: true });
    await send(app, 'DELETE', owner, `/api/messages/${gone.id}`);
    expect(badge(await summaries(app, alice), b.ws)).toEqual({ mention: 0, unread: false });
  });

  it('チャンネルを既読にすると、数と、未読の有無が、減る・消える', async () => {
    const { app, owner, alice, spaces } = await setup();
    const [a] = spaces as [(typeof spaces)[0]];
    const m1 = await post(app, owner, a.open, `1 @${alice.username}`);
    const m2 = await post(app, owner, a.open, `2 @${alice.username}`);
    expect(badge(await summaries(app, alice), a.ws)).toEqual({ mention: 2, unread: true });
    await send(app, 'POST', alice, `/api/channels/${a.open}/read`, { messageId: m1.id });
    expect(badge(await summaries(app, alice), a.ws)).toEqual({ mention: 1, unread: true });
    await send(app, 'POST', alice, `/api/channels/${a.open}/read`, { messageId: m2.id });
    expect(badge(await summaries(app, alice), a.ws)).toEqual({ mention: 0, unread: false });
  });

  it('スレッドの未読の返信も、未読の有無に含める。スレッドを開くと、消える。返信内のメンションも数える', async () => {
    const { app, owner, alice, spaces } = await setup();
    const [a] = spaces as [(typeof spaces)[0]];
    const root = await post(app, alice, a.open, '自分の親');
    // 親(自分の投稿)は、未読ではない。他の人の返信が、スレッドの未読になる
    expect(badge(await summaries(app, alice), a.ws)).toEqual({ mention: 0, unread: false });
    const r = await reply(app, owner, root.id, '返信');
    expect(badge(await summaries(app, alice), a.ws)).toEqual({ mention: 0, unread: true });
    const mention = await reply(app, owner, root.id, `返信 @${alice.username}`);
    expect(badge(await summaries(app, alice), a.ws)).toEqual({ mention: 1, unread: true });
    await send(app, 'POST', alice, `/api/messages/${root.id}/thread/read`, {
      messageId: mention.id,
    });
    expect(badge(await summaries(app, alice), a.ws)).toEqual({ mention: 0, unread: false });
    void r;
  });

  it('メンション数は、参加しているチャンネルのものだけ(退出したあとは、数えない)。未読の有無も同じ', async () => {
    const { app, owner, alice, spaces } = await setup();
    const [a] = spaces as [(typeof spaces)[0]];
    const other = await channel(app, owner, a.ws, 'other');
    await join(app, alice, other);
    await post(app, owner, other, `他 @${alice.username}`);
    expect(badge(await summaries(app, alice), a.ws)).toEqual({ mention: 1, unread: true });
    await send(app, 'POST', alice, `/api/channels/${other}/leave`);
    expect(badge(await summaries(app, alice), a.ws)).toEqual({ mention: 0, unread: false });
  });

  it('参加していないチャンネルのメンション・未読は、数えない(プライベートの非参加も)', async () => {
    const { app, owner, alice, spaces } = await setup();
    const [a] = spaces as [(typeof spaces)[0]];
    const secret = (
      await send(app, 'POST', owner, `/api/workspaces/${a.ws}/channels`, {
        name: 's',
        type: 'private',
      })
    ).json().id as string;
    await post(app, owner, secret, `ひみつ @${alice.username}`); // alice は、非参加なので、メンションは登録されない
    const unjoined = await channel(app, owner, a.ws, 'unjoined'); // alice は、未参加
    await post(app, owner, unjoined, '未参加のチャンネル');
    expect(badge(await summaries(app, alice), a.ws)).toEqual({ mention: 0, unread: false });
  });

  it('kicked のワークスペースは、一覧にも、集計にも、入らない(ほかのワークスペースは、そのまま)', async () => {
    const { app, owner, alice, spaces } = await setup();
    const [a, b] = spaces as [(typeof spaces)[0], (typeof spaces)[0]];
    await post(app, owner, a.open, `a @${alice.username}`);
    await post(app, owner, b.open, `b @${alice.username}`);
    expect(
      (await send(app, 'POST', owner, `/api/workspaces/${a.ws}/members/${alice.id}/kick`))
        .statusCode,
    ).toBe(204);
    const list = await summaries(app, alice);
    expect(list.map((w) => w.id)).not.toContain(a.ws);
    expect(badge(list, b.ws)).toEqual({ mention: 1, unread: true });
    // 行を直接 kicked にしても(ChannelMember が残っていても)、集計されない
    await testDb.db
      .update(memberships)
      .set({ status: 'kicked' })
      .where(eq(memberships.userId, alice.id));
    expect(await summaries(app, alice)).toEqual([]);
  });

  it('所属していないワークスペースの情報は、含まれない。他の人の数は、自分のものに影響しない', async () => {
    const { app, owner, alice, spaces } = await setup();
    const stranger = await createUser(app);
    const mine = await newWorkspace(app, stranger, '自分だけの');
    await post(app, owner, spaces[0]!.open, `x @${alice.username}`);
    const list = await summaries(app, stranger);
    expect(list.map((w) => w.id)).toEqual([mine]);
    expect(list[0]).toMatchObject({ role: 'owner', mentionCount: 0, hasUnread: false });
    expect((await send(app, 'GET', undefined, '/api/workspaces')).statusCode).toBe(401);
  });

  it('ワークスペースの数に、問い合わせの回数が比例しない(1 回で集計する)', async () => {
    const { app, alice } = await setup();
    const spy = vi.spyOn(testDb.db, 'execute');
    await summaries(app, alice);
    expect(spy).toHaveBeenCalledTimes(1);
    spy.mockRestore();
  });
});
