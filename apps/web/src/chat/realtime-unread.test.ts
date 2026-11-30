// @vitest-environment jsdom
import type {
  ChannelResponse,
  MeResponse,
  MessageResponse,
  ServerToClientEvents,
  ThreadSummary,
} from '@raisechat/shared';
import { QueryClient } from '@tanstack/react-query';
import type { Socket } from 'socket.io-client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { adminChannelsKey, channelsKey, threadsKey } from '../api/channels';
import { ME_QUERY_KEY } from '../api/me';
import { WORKSPACES_KEY } from '../api/workspaces';
import { vi } from 'vitest';
import { applyServerEvents, resyncAfterReconnect } from './realtime';
import { resetViewState, setChannelAtLatest, setOpenThread } from './view-state';

function fakeSocket() {
  const handlers: Record<string, (...args: unknown[]) => void> = {};
  const socket = {
    on: (event: string, fn: (...args: unknown[]) => void) => {
      handlers[event] = fn;
    },
  } as unknown as Socket<ServerToClientEvents>;
  return { socket, emit: (event: string, ...args: unknown[]) => handlers[event]!(...args) };
}

const ME = { id: 'me' } as MeResponse;
const channel = (id: string, unreadCount = 0, mentionCount = 0): ChannelResponse => ({
  id,
  workspaceId: 'ws1',
  type: 'public',
  name: id,
  isDefault: false,
  createdBy: null,
  peer: null,
  unreadCount,
  mentionCount,
  muted: false,
});
const thread = (rootId: number, unreadCount = 0, lastReplyId = 10): ThreadSummary => ({
  rootId,
  channelId: 'c1',
  channelType: 'public',
  channelName: 'c1',
  peerName: null,
  rootBody: '親',
  rootAuthor: null,
  replyCount: 1,
  unreadCount,
  lastReplyId,
  channelMuted: false,
});
const message = (id: number, channelId: string, authorId: string, parentId: number | null = null) =>
  ({
    id,
    channelId,
    parentId,
    author: { id: authorId, username: authorId, displayName: authorId, avatarUrl: null },
    body: `m${id}`,
    createdAt: '2026-01-01T00:00:00.000Z',
    editedAt: null,
    replyCount: 0,
    reactions: [],
    mentions: [],
    attachments: [],
    deleted: false,
  }) as MessageResponse;

beforeEach(() => resetViewState());
afterEach(() => {
  resetViewState();
  Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });
});

function setup() {
  const client = new QueryClient();
  client.setQueryData(ME_QUERY_KEY, ME);
  client.setQueryData(channelsKey('ws1'), [channel('c1'), channel('c2', 1, 1)]);
  client.setQueryData(channelsKey('ws2'), [{ ...channel('c9'), workspaceId: 'ws2' }]);
  client.setQueryData(adminChannelsKey('ws1'), [{ id: 'c1', type: 'public', name: 'c1' }]);
  client.setQueryData(threadsKey('ws1'), [thread(1, 0, 10)]);
  client.setQueryData(WORKSPACES_KEY, []);
  const { socket, emit } = fakeSocket();
  applyServerEvents(socket, client);
  const counts = (ws = 'ws1') =>
    Object.fromEntries(
      client
        .getQueryData<ChannelResponse[]>(channelsKey(ws))!
        .map((c) => [c.id, [c.unreadCount, c.mentionCount]]),
    );
  return { client, emit, counts };
}

describe('message:created → 未読数(FR-401)', () => {
  it('他の人の投稿で、そのチャンネルの未読に足す。ほかのチャンネル・ワークスペースは、変えない', () => {
    const { emit, counts } = setup();
    emit('message:created', message(5, 'c1', 'u9'));
    expect(counts()).toEqual({ c1: [1, 0], c2: [1, 1] });
    expect(counts('ws2')).toEqual({ c9: [0, 0] });
  });

  it('自分の投稿(別のタブからも)は、未読に足さない', () => {
    const { emit, counts } = setup();
    emit('message:created', message(5, 'c1', 'me'));
    expect(counts().c1).toEqual([0, 0]);
  });

  it('いま、そのチャンネルの最新まで見ている(タブが見えている)ときは、足さない。タブが見えないとき・最新を見ていないときは、足す', () => {
    const { emit, counts } = setup();
    setChannelAtLatest('c1', true);
    emit('message:created', message(5, 'c1', 'u9'));
    expect(counts().c1).toEqual([0, 0]);
    // タブが隠れている
    Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true });
    emit('message:created', message(6, 'c1', 'u9'));
    expect(counts().c1).toEqual([1, 0]);
    Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });
    // 最新を見ていない(上へ戻っている)
    setChannelAtLatest('c1', false);
    emit('message:created', message(7, 'c1', 'u9'));
    expect(counts().c1).toEqual([2, 0]);
  });

  it('開いていない(一覧にない)チャンネルでも、落ちない。管理の一覧は、触らない(数が壊れない)', () => {
    const { client, emit } = setup();
    emit('message:created', message(5, 'zzz', 'u9'));
    const admin = client.getQueryData<Array<{ id: string; unreadCount?: number }>>(
      adminChannelsKey('ws1'),
    )!;
    expect(admin[0]!.unreadCount).toBeUndefined();
  });
});

describe('mention:created → メンション数(FR-402)', () => {
  it('そのチャンネルの、メンション数に足す(未読数は、変えない)。ワークスペースの一覧を、取り直す対象にする', () => {
    const { client, emit, counts } = setup();
    emit('mention:created', { messageId: 5, channelId: 'c1', workspaceId: 'ws1' });
    emit('mention:created', { messageId: 6, channelId: 'c1', workspaceId: 'ws1' });
    expect(counts().c1).toEqual([0, 2]);
    expect(client.getQueryState(WORKSPACES_KEY)!.isInvalidated).toBe(true);
  });
});

describe('read:updated → 別のタブの既読の反映(FR-401)', () => {
  it('チャンネル: サーバーの値で、未読数とメンション数を置き換える(冪等)', () => {
    const { emit, counts } = setup();
    const payload = {
      kind: 'channel',
      channelId: 'c2',
      workspaceId: 'ws1',
      lastReadMessageId: 9,
      unreadCount: 0,
      mentionCount: 0,
    };
    emit('read:updated', payload);
    emit('read:updated', payload);
    expect(counts().c2).toEqual([0, 0]);
  });

  it('スレッド: そのスレッドの未読を置き換え、チャンネルのメンション数も更新する(チャンネルの未読数は、変えない)', () => {
    const { client, emit, counts } = setup();
    client.setQueryData(threadsKey('ws1'), [thread(1, 3, 10)]);
    emit('read:updated', {
      kind: 'thread',
      rootId: 1,
      channelId: 'c2',
      workspaceId: 'ws1',
      lastReadMessageId: 10,
      unreadCount: 0,
      mentionCount: 0,
    });
    expect(client.getQueryData<ThreadSummary[]>(threadsKey('ws1'))![0]!.unreadCount).toBe(0);
    expect(counts().c2).toEqual([1, 0]);
  });
});

describe('thread:reply-created → スレッドの未読(FR-401)', () => {
  const created = (id: number, authorId: string, parentId = 1) => ({
    reply: message(id, 'c1', authorId, parentId),
    replyCount: 2,
  });

  it('参加しているスレッド(一覧にある)の、他の人の返信で、未読に足す。チャンネルの未読数は、変えない', () => {
    const { client, emit, counts } = setup();
    emit('thread:reply-created', created(11, 'u9'));
    const [t] = client.getQueryData<ThreadSummary[]>(threadsKey('ws1'))!;
    expect(t).toMatchObject({ unreadCount: 1, replyCount: 2, lastReplyId: 11 });
    expect(counts().c1).toEqual([0, 0]);
  });

  it('自分の返信・いま、そのスレッドのパネルを見ているときは、足さない。同じ返信が重ねて届いても、足さない', () => {
    const { client, emit } = setup();
    emit('thread:reply-created', created(11, 'me'));
    expect(client.getQueryData<ThreadSummary[]>(threadsKey('ws1'))![0]!.unreadCount).toBe(0);
    setOpenThread(1);
    emit('thread:reply-created', created(12, 'u9'));
    expect(client.getQueryData<ThreadSummary[]>(threadsKey('ws1'))![0]!.unreadCount).toBe(0);
    setOpenThread(null);
    emit('thread:reply-created', created(13, 'u9'));
    emit('thread:reply-created', created(13, 'u9'));
    expect(client.getQueryData<ThreadSummary[]>(threadsKey('ws1'))![0]!.unreadCount).toBe(1);
  });

  it('一覧にないスレッド(自分が参加者になったか、分からない)は、スレッドの一覧を、取り直す対象にする', () => {
    const { client, emit } = setup();
    emit('thread:reply-created', created(11, 'u9', 99));
    expect(client.getQueryState(threadsKey('ws1'))!.isInvalidated).toBe(true);
  });
});

describe('削除・再接続 → 数を取り直す(設計書 §6.4、§6.5)', () => {
  it('message:deleted・thread:reply-deleted: チャンネル・スレッド・ワークスペースの一覧を、取り直す対象にする(管理の一覧は、除く)', () => {
    for (const [event, payload] of [
      ['message:deleted', { id: 5, channelId: 'c1', replyCount: 0 }],
      ['thread:reply-deleted', { id: 5, channelId: 'c1', parentId: 1, replyCount: 0 }],
    ] as const) {
      const { client, emit } = setup();
      emit(event, payload);
      expect(client.getQueryState(channelsKey('ws1'))!.isInvalidated).toBe(true);
      expect(client.getQueryState(threadsKey('ws1'))!.isInvalidated).toBe(true);
      expect(client.getQueryState(WORKSPACES_KEY)!.isInvalidated).toBe(true);
      expect(client.getQueryState(adminChannelsKey('ws1'))!.isInvalidated).toBe(false);
    }
  });

  it('再接続のあと: スレッドの一覧も、取り直す対象にする(チャンネルの数と一緒に、置き換える)', () => {
    const { client } = setup();
    resyncAfterReconnect(client);
    expect(client.getQueryState(channelsKey('ws1'))!.isInvalidated).toBe(true);
    expect(client.getQueryState(threadsKey('ws1'))!.isInvalidated).toBe(true);
  });
});

describe('横断のバッジ(ワークスペースの一覧。FR-207)', () => {
  const summary = (id: string, mentionCount = 0, hasUnread = false) => ({
    id,
    name: id,
    role: 'member' as const,
    mentionCount,
    hasUnread,
  });
  function setupWorkspaces() {
    const client = new QueryClient();
    client.setQueryData(ME_QUERY_KEY, ME);
    client.setQueryData(WORKSPACES_KEY, [summary('ws1'), summary('ws2')]);
    client.setQueryData(channelsKey('ws1'), [channel('c1')]);
    client.setQueryData(channelsKey('ws2'), [{ ...channel('c9'), workspaceId: 'ws2' }]);
    const onMention = vi.fn();
    const { socket, emit } = fakeSocket();
    applyServerEvents(socket, client, { onMention });
    const list = () =>
      client
        .getQueryData<Array<ReturnType<typeof summary>>>(WORKSPACES_KEY)!
        .map((w) => [w.id, w.mentionCount, w.hasUnread]);
    return { client, emit, list, onMention };
  }

  it('他のワークスペースのチャンネルへの、他の人の投稿で、そのワークスペースが、未読ありになる(ほかは、変わらない)', () => {
    const { emit, list } = setupWorkspaces();
    emit('message:created', message(5, 'c9', 'u9'));
    expect(list()).toEqual([
      ['ws1', 0, false],
      ['ws2', 0, true],
    ]);
  });

  it('自分の投稿・いま最新を見ているチャンネルの投稿では、未読ありにしない', () => {
    const { emit, list } = setupWorkspaces();
    emit('message:created', message(5, 'c9', 'me'));
    setChannelAtLatest('c1', true);
    emit('message:created', message(6, 'c1', 'u9'));
    expect(list()).toEqual([
      ['ws1', 0, false],
      ['ws2', 0, false],
    ]);
  });

  it('チャンネルが、どのワークスペースのものか分からない(まだ開いていない)ときは、一覧を、取り直す対象にする', () => {
    const { client, emit } = setupWorkspaces();
    emit('message:created', message(5, 'zzz', 'u9'));
    expect(client.getQueryState(WORKSPACES_KEY)!.isInvalidated).toBe(true);
  });

  it('メンションで、そのワークスペースのメンション数に足し(取り直す対象にもする)、画面の側に知らせる(通知の判断のため)', () => {
    const { client, emit, list, onMention } = setupWorkspaces();
    const payload = { messageId: 7, channelId: 'c9', workspaceId: 'ws2' };
    emit('mention:created', payload);
    expect(list()).toEqual([
      ['ws1', 0, false],
      ['ws2', 1, false],
    ]);
    expect(client.getQueryState(WORKSPACES_KEY)!.isInvalidated).toBe(true);
    expect(onMention).toHaveBeenCalledWith(payload);
  });

  it('スレッドの、他の人の返信で、一覧を取り直す対象にする。自分の返信では、しない', () => {
    const { client, emit } = setupWorkspaces();
    emit('thread:reply-created', { reply: message(11, 'c1', 'me', 1), replyCount: 1 });
    expect(client.getQueryState(WORKSPACES_KEY)!.isInvalidated).toBe(false);
    emit('thread:reply-created', { reply: message(12, 'c1', 'u9', 1), replyCount: 2 });
    expect(client.getQueryState(WORKSPACES_KEY)!.isInvalidated).toBe(true);
  });

  it('再接続のあと: ワークスペースの一覧(横断のバッジ)も、取り直す対象にする', () => {
    const { client } = setupWorkspaces();
    resyncAfterReconnect(client);
    expect(client.getQueryState(WORKSPACES_KEY)!.isInvalidated).toBe(true);
  });
});

describe('ミュート(FR-403)', () => {
  const summary = (id: string, mentionCount = 0, hasUnread = false) => ({
    id,
    name: id,
    role: 'member' as const,
    mentionCount,
    hasUnread,
  });
  function setupMuted() {
    const client = new QueryClient();
    client.setQueryData(ME_QUERY_KEY, ME);
    client.setQueryData(channelsKey('ws1'), [{ ...channel('c1', 2), muted: true }, channel('c2')]);
    client.setQueryData(WORKSPACES_KEY, [summary('ws1')]);
    const { socket, emit } = fakeSocket();
    applyServerEvents(socket, client);
    const state = () =>
      client
        .getQueryData<ChannelResponse[]>(channelsKey('ws1'))!
        .map((c) => [c.id, c.unreadCount, c.mentionCount, c.muted]);
    const workspace = () => client.getQueryData<ReturnType<typeof summary>[]>(WORKSPACES_KEY)![0]!;
    return { client, emit, state, workspace };
  }

  it('message:created: ミュート中のチャンネルは、未読にも、ワークスペースの未読ありにも足さない。ミュートでないチャンネルは足す', () => {
    const { emit, state, workspace } = setupMuted();
    emit('message:created', message(5, 'c1', 'u9'));
    expect(state()).toEqual([
      ['c1', 2, 0, true],
      ['c2', 0, 0, false],
    ]);
    expect(workspace().hasUnread).toBe(false);
    emit('message:created', message(6, 'c2', 'u9'));
    expect(state()[1]).toEqual(['c2', 1, 0, false]);
    expect(workspace().hasUnread).toBe(true);
  });

  it('mention:created: ミュート中でも、メンション数に足す(ワークスペースのメンション数にも)', () => {
    const { emit, state, workspace } = setupMuted();
    emit('mention:created', { channelId: 'c1', workspaceId: 'ws1', messageId: 5 });
    expect(state()[0]).toEqual(['c1', 2, 1, true]);
    expect(workspace().mentionCount).toBe(1);
  });

  it('thread:reply-created: ミュート中でも、スレッドの未読は実際の数で足す(合計の側で除く)', () => {
    const { client, emit } = setupMuted();
    client.setQueryData(threadsKey('ws1'), [{ ...thread(1, 0, 10), channelMuted: true }]);
    emit('thread:reply-created', { reply: message(11, 'c1', 'u9', 1), replyCount: 2 });
    expect(client.getQueryData<ThreadSummary[]>(threadsKey('ws1'))![0]!.unreadCount).toBe(1);
  });

  it('channel:muted: 別のタブの操作を反映する(設定・解除)。一覧と横断のバッジを取り直す対象にする', () => {
    const { client, emit, state } = setupMuted();
    const invalidated = vi.spyOn(client, 'invalidateQueries');
    emit('channel:muted', { channelId: 'c2', workspaceId: 'ws1', muted: true });
    expect(state()[1]![3]).toBe(true);
    const keys = invalidated.mock.calls.map((c) => JSON.stringify(c[0]?.queryKey));
    expect(keys).toContain(JSON.stringify(channelsKey('ws1')));
    expect(keys).toContain(JSON.stringify(WORKSPACES_KEY));
    emit('channel:muted', { channelId: 'c2', workspaceId: 'ws1', muted: false });
    expect(state()[1]![3]).toBe(false);
  });
});
