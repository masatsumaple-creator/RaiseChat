import { eq, sql } from 'drizzle-orm';
import type { FastifyInstance, LightMyRequestResponse } from 'fastify';
import type { AddressInfo } from 'node:net';
import { io as connectIo, type Socket as ClientSocket } from 'socket.io-client';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { buildApp } from '../app';
import { loadConfig } from '../config';
import {
  attachments,
  channelMembers,
  channels,
  memberships,
  mentions,
  messages,
  reactions,
  storageDeletions,
  threadMembers,
} from '../db/schema';
import { SESSION_COOKIE_NAME } from '../session-cookie';
import { LocalDiskStorage } from '../storage/storage';
import { createTestDatabase } from '../test/db';
import { fileOfSize, makeTempDir, multipart, PNG_HEADER } from '../test/files';

const ORIGIN = 'http://localhost:5173';
const PASSWORD = 'correct-horse-battery';
const NOT_FOUND = { code: 'not_found', message: '見つかりません。' };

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
  const username = `del_user_${counter}`;
  const res = await app.inject({
    method: 'POST',
    url: '/api/auth/register',
    headers: { origin: ORIGIN },
    payload: { username, password: PASSWORD },
    remoteAddress: `10.230.${Math.floor(counter / 250)}.${counter % 250}`,
  });
  expect(res.statusCode).toBe(201);
  const token = res.cookies.find((c) => c.name === SESSION_COOKIE_NAME)!.value;
  return { username, token, id: res.json().user.id as string };
}

function send(
  app: FastifyInstance,
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE',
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

const del = (app: FastifyInstance, user: TestUser | undefined, ch: string) =>
  send(app, 'DELETE', user, `/api/channels/${ch}`);

async function newWorkspace(app: FastifyInstance, owner: TestUser, name = 'A') {
  const res = await send(app, 'POST', owner, '/api/workspaces', { name });
  expect(res.statusCode).toBe(201);
  return res.json().id as string;
}

async function addMember(ws: string, user: TestUser, status: 'active' | 'kicked' = 'active') {
  await testDb.db
    .insert(memberships)
    .values({ workspaceId: ws, userId: user.id, role: 'member', status });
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

async function setup() {
  const app = makeApp();
  const owner = await createUser(app);
  const alice = await createUser(app); // 一般のメンバー
  const bob = await createUser(app); // 一般のメンバー
  const kicked = await createUser(app);
  const outsider = await createUser(app); // 別のワークスペースのオーナー
  const ws = await newWorkspace(app, owner);
  const ws2 = await newWorkspace(app, outsider, 'B');
  await addMember(ws, alice);
  await addMember(ws, bob);
  await addMember(ws, kicked, 'kicked');
  const general = (
    await testDb.db.select().from(channels).where(eq(channels.workspaceId, ws))
  ).find((c) => c.isDefault)!.id;
  return { app, owner, alice, bob, kicked, outsider, ws, ws2, general };
}

async function countRows(ch: string) {
  const [m] = await testDb.db
    .select({ n: sql<number>`count(*)::int` })
    .from(messages)
    .where(eq(messages.channelId, ch));
  const [c] = await testDb.db
    .select({ n: sql<number>`count(*)::int` })
    .from(channelMembers)
    .where(eq(channelMembers.channelId, ch));
  return { messages: m!.n, members: c!.n };
}

describe('DELETE /api/channels/:ch(FR-303。判定の順序は §4.4)', () => {
  it('(1) 存在しない・形式違い → 404。未ログインは 401', async () => {
    const { app, owner, ws } = await setup();
    const ch = await channel(app, owner, ws, 'x');
    expect((await del(app, owner, '00000000-0000-4000-8000-000000000000')).statusCode).toBe(404);
    expect((await del(app, owner, 'not-a-uuid')).statusCode).toBe(404);
    expect((await del(app, undefined, ch)).statusCode).toBe(401);
  });

  it('(2) オーナーでない人: 参加者、または、パブリックの active なメンバーは 403。それ以外(非参加のプライベート・DM・別のワークスペース・kicked)は 404', async () => {
    const { app, owner, alice, bob, kicked, outsider, ws } = await setup();
    const open = await channel(app, owner, ws, 'open');
    await join(app, alice, open);
    const secret = await channel(app, owner, ws, 'secret', 'private');
    await send(app, 'POST', owner, `/api/channels/${secret}/members`, { userId: alice.id });
    const dm = (
      await send(app, 'POST', alice, `/api/workspaces/${ws}/dms`, { userId: bob.id })
    ).json().id as string;

    // 403: 参加者(パブリック・プライベート・DM)、パブリックの非参加の active メンバー
    expect((await del(app, alice, open)).statusCode).toBe(403);
    expect((await del(app, alice, secret)).statusCode).toBe(403);
    expect((await del(app, alice, dm)).statusCode).toBe(403);
    expect((await del(app, bob, open)).statusCode).toBe(403);
    // 404: 非参加のプライベート・DM(存在を隠す)、別のワークスペースの人、kicked の人
    expect((await del(app, bob, secret)).statusCode).toBe(404);
    expect((await del(app, kicked, open)).statusCode).toBe(404);
    expect((await del(app, kicked, secret)).statusCode).toBe(404);
    for (const ch of [open, secret, dm]) {
      const res = await del(app, outsider, ch);
      expect(res.statusCode).toBe(404);
      expect(res.json()).toEqual(NOT_FOUND);
    }
    const third = await createUser(app);
    await addMember(ws, third);
    expect((await del(app, third, dm)).statusCode).toBe(404);
    // どれも、消えていない
    for (const ch of [open, secret, dm]) {
      expect(await testDb.db.select().from(channels).where(eq(channels.id, ch))).toHaveLength(1);
    }
  });

  it('(3) オーナー: DM は、参加者なら 400、非参加なら 404。(4) 既定チャンネルは 400', async () => {
    const { app, owner, alice, bob, ws, general } = await setup();
    const dmOwn = (
      await send(app, 'POST', owner, `/api/workspaces/${ws}/dms`, { userId: alice.id })
    ).json().id as string;
    const dmOthers = (
      await send(app, 'POST', alice, `/api/workspaces/${ws}/dms`, { userId: bob.id })
    ).json().id as string;
    const own = await del(app, owner, dmOwn);
    expect(own.statusCode).toBe(400);
    expect(own.json().code).toBe('cannot_delete');
    expect((await del(app, owner, dmOthers)).statusCode).toBe(404);
    const def = await del(app, owner, general);
    expect(def.statusCode).toBe(400);
    for (const ch of [dmOwn, dmOthers, general]) {
      expect(await testDb.db.select().from(channels).where(eq(channels.id, ch))).toHaveLength(1);
    }
  });

  it('(5) オーナーは、パブリックも、自分が参加していないプライベートも、削除できる(204)。削除後は 404', async () => {
    const { app, owner, alice, ws } = await setup();
    const open = await channel(app, owner, ws, 'open');
    const secret = await channel(app, alice, ws, 'secret', 'private'); // オーナーは、参加者でない
    await post(app, alice, secret, 'ひみつ');
    expect((await del(app, owner, open)).statusCode).toBe(204);
    expect((await del(app, owner, secret)).statusCode).toBe(204);
    for (const ch of [open, secret]) {
      expect(await testDb.db.select().from(channels).where(eq(channels.id, ch))).toEqual([]);
    }
    expect((await del(app, owner, open)).statusCode).toBe(404);
    // 一覧からも消える
    const list = (await send(app, 'GET', alice, `/api/workspaces/${ws}/channels`)).json() as Array<{
      id: string;
    }>;
    expect(list.map((c) => c.id)).not.toContain(secret);
  });

  it('配下のデータが、すべて消える(ChannelMember・メッセージ・返信・リアクション・メンション・ThreadMember・添付)。ほかのチャンネルは、そのまま', async () => {
    const { app, owner, alice, bob, ws } = await setup();
    const doomed = await channel(app, owner, ws, 'doomed');
    const keep = await channel(app, owner, ws, 'keep');
    for (const u of [alice, bob]) {
      await join(app, u, doomed);
      await join(app, u, keep);
    }
    const root = await post(app, alice, doomed, `親 @${bob.username}`);
    await send(app, 'POST', bob, `/api/messages/${root.id}/replies`, { body: '返信' });
    await send(app, 'PUT', bob, `/api/messages/${root.id}/reactions/${encodeURIComponent('👍')}`);
    const { payload, contentType } = multipart([
      { name: 'body', value: '添付' },
      { name: 'files', filename: 'a.png', data: fileOfSize(PNG_HEADER, 200) },
    ]);
    const withFile = await app.inject({
      method: 'POST',
      url: `/api/channels/${doomed}/messages`,
      headers: { origin: ORIGIN, 'content-type': contentType },
      cookies: { [SESSION_COOKIE_NAME]: alice.token },
      payload,
    });
    expect(withFile.statusCode, withFile.body).toBe(201);
    const [attachment] = await testDb.db
      .select()
      .from(attachments)
      .where(eq(attachments.messageId, withFile.json().id));
    const kept = await post(app, alice, keep, '残る');

    // 削除の前: それぞれの行がある
    const ids = (
      await testDb.db
        .select({ id: messages.id })
        .from(messages)
        .where(eq(messages.channelId, doomed))
    ).map((m) => m.id);
    expect(ids.length).toBe(3);
    expect(
      await testDb.db.select().from(reactions).where(eq(reactions.messageId, root.id)),
    ).toHaveLength(1);
    expect(
      await testDb.db.select().from(mentions).where(eq(mentions.messageId, root.id)),
    ).toHaveLength(1);
    expect(
      await testDb.db.select().from(threadMembers).where(eq(threadMembers.rootMessageId, root.id)),
    ).not.toHaveLength(0);

    expect((await del(app, owner, doomed)).statusCode).toBe(204);

    expect(await countRows(doomed)).toEqual({ messages: 0, members: 0 });
    for (const id of ids) {
      expect(await testDb.db.select().from(reactions).where(eq(reactions.messageId, id))).toEqual(
        [],
      );
      expect(await testDb.db.select().from(mentions).where(eq(mentions.messageId, id))).toEqual([]);
      expect(
        await testDb.db.select().from(attachments).where(eq(attachments.messageId, id)),
      ).toEqual([]);
      expect(
        await testDb.db.select().from(threadMembers).where(eq(threadMembers.rootMessageId, id)),
      ).toEqual([]);
    }
    // ほかのチャンネルは、そのまま
    expect(await countRows(keep)).toEqual({ messages: 1, members: 3 });
    expect(await testDb.db.select().from(messages).where(eq(messages.id, kept.id))).toHaveLength(1);

    // 添付の実体は、削除キューに積まれ、ワーカーの実行で、消える
    const queued = await testDb.db
      .select()
      .from(storageDeletions)
      .where(eq(storageDeletions.storageKey, attachment!.storageKey));
    expect(queued).toHaveLength(1);
    await vi.waitFor(async () => expect(await storage.get(attachment!.storageKey)).toBeNull());
  });

  it('削除後は、チャンネル・メッセージ・添付を指定する API は、すべて 404。検索の結果にも出ない', async () => {
    const { app, owner, alice, ws } = await setup();
    const doomed = await channel(app, owner, ws, 'doomed');
    await join(app, alice, doomed);
    const root = await post(app, alice, doomed, 'ひみつの たこやき');
    const { payload, contentType } = multipart([
      { name: 'body', value: '添付つきの たこやき' },
      { name: 'files', filename: 'a.png', data: fileOfSize(PNG_HEADER, 200) },
    ]);
    const withFile = (
      await app.inject({
        method: 'POST',
        url: `/api/channels/${doomed}/messages`,
        headers: { origin: ORIGIN, 'content-type': contentType },
        cookies: { [SESSION_COOKIE_NAME]: alice.token },
        payload,
      })
    ).json() as { attachments: Array<{ id: string }> };
    expect(
      (await send(app, 'GET', alice, `/api/workspaces/${ws}/search?q=たこやき`)).json().results,
    ).toHaveLength(2);

    expect((await del(app, owner, doomed)).statusCode).toBe(204);

    const gone = [
      send(app, 'GET', alice, `/api/channels/${doomed}/messages`),
      send(app, 'POST', alice, `/api/channels/${doomed}/messages`, { body: 'x' }),
      send(app, 'GET', alice, `/api/channels/${doomed}/members`),
      send(app, 'POST', alice, `/api/channels/${doomed}/join`),
      send(app, 'POST', alice, `/api/channels/${doomed}/leave`),
      send(app, 'PATCH', alice, `/api/messages/${root.id}`, { body: 'x' }),
      send(app, 'DELETE', alice, `/api/messages/${root.id}`),
      send(app, 'GET', alice, `/api/messages/${root.id}/replies`),
      send(app, 'POST', alice, `/api/messages/${root.id}/replies`, { body: 'x' }),
      send(app, 'PUT', alice, `/api/messages/${root.id}/reactions/${encodeURIComponent('👍')}`),
      send(app, 'GET', alice, `/api/attachments/${withFile.attachments[0]!.id}`),
      send(app, 'GET', owner, `/api/attachments/${withFile.attachments[0]!.id}`),
    ];
    for (const res of await Promise.all(gone)) expect(res.statusCode).toBe(404);
    expect(
      (await send(app, 'GET', alice, `/api/workspaces/${ws}/search?q=たこやき`)).json().results,
    ).toEqual([]);
  });

  it('削除と同時の投稿(参照先がなくなった)は、500 ではなく 404 になり、メッセージは残らない', async () => {
    const { app, owner, alice, ws } = await setup();
    const doomed = await channel(app, owner, ws, 'doomed');
    await join(app, alice, doomed);
    // 削除を、未コミットのまま止める(チャンネルの行を、ロックしたまま)
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    let locked!: () => void;
    const inFlight = new Promise<void>((resolve) => (locked = resolve));
    const deleting = testDb.db.transaction(async (tx) => {
      await tx.delete(channels).where(eq(channels.id, doomed));
      locked();
      await gate;
    });
    await inFlight;
    // 投稿は、チャンネルが、まだ見えている間に、参加者の確認を通り、行の挿入で、削除を待つ
    const pending = send(app, 'POST', alice, `/api/channels/${doomed}/messages`, { body: '同時' });
    await new Promise((resolve) => setTimeout(resolve, 400));
    release();
    await deleting;
    const res = await pending;
    expect(res.statusCode).toBe(404);
    expect(res.json()).toEqual(NOT_FOUND);
    expect(await countRows(doomed)).toEqual({ messages: 0, members: 0 });
  });

  it('本物の削除と、同時の投稿を並べても、メッセージが残らない(201 か 404 のどちらか)', async () => {
    for (let i = 0; i < 4; i += 1) {
      const { app, owner, alice, ws } = await setup();
      const doomed = await channel(app, owner, ws, `doomed${i}`);
      await join(app, alice, doomed);
      const [d, p1, p2] = await Promise.all([
        del(app, owner, doomed),
        send(app, 'POST', alice, `/api/channels/${doomed}/messages`, { body: 'a' }),
        send(app, 'POST', alice, `/api/channels/${doomed}/messages`, { body: 'b' }),
      ]);
      expect(d.statusCode).toBe(204);
      expect([201, 404]).toContain(p1.statusCode);
      expect([201, 404]).toContain(p2.statusCode);
      expect(await countRows(doomed), `試行 ${i}`).toEqual({ messages: 0, members: 0 });
    }
  });
});

describe('WebSocket: channel:deleted(設計書 §6.3。先に通知してから、全員を外す)', () => {
  async function setupWs() {
    const config = loadConfig({ ALLOWED_ORIGIN: ORIGIN });
    const app = buildApp({ config, db: testDb.db, storage, logger: false });
    apps.push(app);
    await app.listen({ port: 0, host: '127.0.0.1' });
    const url = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`;
    const owner = await createUser(app);
    const alice = await createUser(app); // 参加者
    const bob = await createUser(app); // 同じワークスペースで、チャンネルに非参加
    const other = await createUser(app); // 別のワークスペース
    const ws = await newWorkspace(app, owner);
    const ws2 = await newWorkspace(app, other, 'B');
    await addMember(ws, alice);
    await addMember(ws, bob);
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
    return { app, owner, alice, bob, other, ws, ws2, connect };
  }
  const settle = () => new Promise((resolve) => setTimeout(resolve, 300));
  const roomSize = async (app: FastifyInstance, room: string) =>
    (
      await (
        app as unknown as {
          realtime: { io: { in: (r: string) => { fetchSockets: () => Promise<unknown[]> } } };
        }
      ).realtime.io
        .in(room)
        .fetchSockets()
    ).length;

  it('パブリック: ws ルームの全員(参加していない人も)に届き、別のワークスペースには届かない。その後、ch ルームは空になる', async () => {
    const { app, owner, alice, bob, other, ws, connect } = await setupWs();
    const open = await channel(app, owner, ws, 'open');
    await join(app, alice, open);
    const aliceRec = await connect(alice);
    const bobRec = await connect(bob);
    const otherRec = await connect(other);
    expect(await roomSize(app, `ch:${open}`)).toBeGreaterThan(0);

    expect((await del(app, owner, open)).statusCode).toBe(204);
    const expected = [{ channelId: open, workspaceId: ws }];
    await vi.waitFor(() => expect(aliceRec.of('channel:deleted')).toEqual(expected));
    await vi.waitFor(() => expect(bobRec.of('channel:deleted')).toEqual(expected));
    await settle();
    expect(otherRec.of('channel:deleted')).toEqual([]);
    expect(await roomSize(app, `ch:${open}`)).toBe(0);
  });

  it('プライベート: 参加者(オーナー以外も)だけに届く。参加していない人には届かない。その後、ch ルームは空になる', async () => {
    const { app, owner, alice, bob, ws, connect } = await setupWs();
    const secret = await channel(app, owner, ws, 'secret', 'private');
    await send(app, 'POST', owner, `/api/channels/${secret}/members`, { userId: alice.id });
    const ownerRec = await connect(owner);
    const aliceRec = await connect(alice);
    const bobRec = await connect(bob);

    expect((await del(app, owner, secret)).statusCode).toBe(204);
    const expected = [{ channelId: secret, workspaceId: ws }];
    await vi.waitFor(() => expect(ownerRec.of('channel:deleted')).toEqual(expected));
    await vi.waitFor(() => expect(aliceRec.of('channel:deleted')).toEqual(expected));
    await settle();
    expect(bobRec.of('channel:deleted')).toEqual([]);
    expect(await roomSize(app, `ch:${secret}`)).toBe(0);
  });

  it('削除の後は、そのチャンネルのイベントは、誰にも届かない(同じ ID のイベントも送られない)', async () => {
    const { app, owner, alice, ws, connect } = await setupWs();
    const open = await channel(app, owner, ws, 'open');
    await join(app, alice, open);
    const aliceRec = await connect(alice);
    await post(app, owner, open, '前');
    await vi.waitFor(() => expect(aliceRec.of('message:created')).toHaveLength(1));
    await del(app, owner, open);
    await settle();
    expect(aliceRec.of('message:created')).toHaveLength(1);
  });
});

describe('キック済みの人の、削除への影響', () => {
  it('キックされたオーナー以外の人は、パブリックの削除で 404(存在を知る権利がない)', async () => {
    const { app, owner, kicked, ws } = await setup();
    const open = await channel(app, owner, ws, 'open');
    expect((await del(app, kicked, open)).statusCode).toBe(404);
  });
});
