// @vitest-environment jsdom
import type { ChannelResponse, ServerToClientEvents, WorkspaceResponse } from '@raisechat/shared';
import { QueryClient } from '@tanstack/react-query';
import type { Socket } from 'socket.io-client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { adminChannelsKey, channelMembersKey, channelsKey, messagesKey } from '../api/channels';
import { kickedKey, membersKey, workspaceKey, WORKSPACES_KEY } from '../api/workspaces';
import { getLastWorkspace, setLastWorkspace } from '../auth/last-workspace';
import { applyServerEvents } from './realtime';

/** socket.io-client の代わり。登録されたハンドラを、テストから呼べる */
function fakeSocket() {
  const handlers: Record<string, (...args: unknown[]) => void> = {};
  const socket = {
    on: (event: string, fn: (...args: unknown[]) => void) => {
      handlers[event] = fn;
    },
  } as unknown as Socket<ServerToClientEvents>;
  return { socket, emit: (event: string, ...args: unknown[]) => handlers[event]!(...args) };
}

const WS: WorkspaceResponse = { id: 'ws1', name: 'チーム', role: 'member' };
const channel = (id: string, name: string): ChannelResponse => ({
  id,
  workspaceId: 'ws1',
  type: 'public',
  name,
  isDefault: false,
  createdBy: null,
  peer: null,
  unreadCount: 0,
  mentionCount: 0,
  muted: false,
});

beforeEach(() => localStorage.clear());
afterEach(() => localStorage.clear());

function setup() {
  const client = new QueryClient();
  client.setQueryData(WORKSPACES_KEY, [WS, { id: 'ws2', name: '別', role: 'member' }]);
  client.setQueryData(workspaceKey('ws1'), WS);
  client.setQueryData(channelsKey('ws1'), [channel('c1', 'general'), channel('c2', '雑談')]);
  client.setQueryData(messagesKey('c1'), { pages: [], pageParams: [] });
  client.setQueryData(messagesKey('c2'), { pages: [], pageParams: [] });
  client.setQueryData(channelMembersKey('c1'), []);
  client.setQueryData(workspaceKey('ws2'), { id: 'ws2', name: '別', role: 'member' });
  client.setQueryData(channelsKey('ws2'), [{ ...channel('c9', 'other'), workspaceId: 'ws2' }]);
  client.setQueryData(messagesKey('c9'), { pages: [], pageParams: [] });
  const handlers = { onWorkspaceRemoved: vi.fn(), onChannelDeleted: vi.fn() };
  const { socket, emit } = fakeSocket();
  applyServerEvents(socket, client, handlers);
  return { client, emit, handlers };
}

describe('workspace:removed(キックされた。FR-302)', () => {
  it('画面側に、ワークスペースの ID と、名前を知らせる。そのワークスペースのキャッシュを捨て、ワークスペースの一覧を取り直す対象にする', () => {
    const { client, emit, handlers } = setup();
    setLastWorkspace('ws1');
    emit('workspace:removed', { workspaceId: 'ws1' });
    expect(handlers.onWorkspaceRemoved).toHaveBeenCalledWith('ws1', 'チーム');
    // そのワークスペースの、ワークスペース・チャンネル・メッセージ・参加者のキャッシュは、なくなる
    expect(client.getQueryData(workspaceKey('ws1'))).toBeUndefined();
    expect(client.getQueryData(channelsKey('ws1'))).toBeUndefined();
    expect(client.getQueryData(messagesKey('c1'))).toBeUndefined();
    expect(client.getQueryData(messagesKey('c2'))).toBeUndefined();
    expect(client.getQueryData(channelMembersKey('c1'))).toBeUndefined();
    // 一覧からは、すぐに外す(ホームが、古い一覧で、そのワークスペースへ戻さないため)。そのうえで、取り直す対象
    expect(client.getQueryData<WorkspaceResponse[]>(WORKSPACES_KEY)!.map((w) => w.id)).toEqual([
      'ws2',
    ]);
    expect(client.getQueryState(WORKSPACES_KEY)!.isInvalidated).toBe(true);
    // 最後に開いたワークスペースが、これなら、忘れる
    expect(getLastWorkspace()).toBeNull();
  });

  it('他のワークスペースのキャッシュと、最後に開いたワークスペースの記録は、そのまま', () => {
    const { client, emit } = setup();
    setLastWorkspace('ws2');
    emit('workspace:removed', { workspaceId: 'ws1' });
    expect(client.getQueryData(workspaceKey('ws2'))).toBeDefined();
    expect(client.getQueryData(channelsKey('ws2'))).toBeDefined();
    expect(client.getQueryData(messagesKey('c9'))).toBeDefined();
    expect(getLastWorkspace()).toBe('ws2');
  });

  it('キャッシュにない(開いていない)ワークスペースでも、落ちず、名前は undefined で知らせる', () => {
    const { emit, handlers } = setup();
    emit('workspace:removed', { workspaceId: 'unknown' });
    expect(handlers.onWorkspaceRemoved).toHaveBeenCalledWith('unknown', undefined);
  });
});

describe('member:removed(ほかの人がキックされた)', () => {
  it('メンバー一覧と、キック済みの一覧を、取り直す対象にする(他のワークスペースは、そのまま)', () => {
    const { client, emit } = setup();
    client.setQueryData(membersKey('ws1'), []);
    client.setQueryData(kickedKey('ws1'), []);
    client.setQueryData(membersKey('ws2'), []);
    emit('member:removed', { workspaceId: 'ws1', userId: 'u9' });
    expect(client.getQueryState(membersKey('ws1'))!.isInvalidated).toBe(true);
    expect(client.getQueryState(kickedKey('ws1'))!.isInvalidated).toBe(true);
    expect(client.getQueryState(membersKey('ws2'))!.isInvalidated).toBe(false);
  });
});

describe('channel:deleted(チャンネルの削除。FR-303)', () => {
  it('画面側に、チャンネルの ID と名前を知らせる。そのチャンネルのキャッシュを捨て、チャンネル一覧と管理の一覧を、取り直す対象にする', () => {
    const { client, emit, handlers } = setup();
    client.setQueryData(adminChannelsKey('ws1'), []);
    emit('channel:deleted', { channelId: 'c2', workspaceId: 'ws1' });
    expect(handlers.onChannelDeleted).toHaveBeenCalledWith('c2', 'ws1', '雑談');
    expect(client.getQueryData(messagesKey('c2'))).toBeUndefined();
    expect(client.getQueryState(channelsKey('ws1'))!.isInvalidated).toBe(true);
    expect(client.getQueryState(adminChannelsKey('ws1'))!.isInvalidated).toBe(true);
    // 他のチャンネル・他のワークスペースは、そのまま
    expect(client.getQueryData(messagesKey('c1'))).toBeDefined();
    expect(client.getQueryData(messagesKey('c9'))).toBeDefined();
    expect(client.getQueryState(channelsKey('ws2'))!.isInvalidated).toBe(false);
  });

  it('キャッシュにないチャンネルでも、落ちない(名前は undefined)', () => {
    const { emit, handlers } = setup();
    emit('channel:deleted', { channelId: 'zzz', workspaceId: 'ws1' });
    expect(handlers.onChannelDeleted).toHaveBeenCalledWith('zzz', 'ws1', undefined);
  });
});
