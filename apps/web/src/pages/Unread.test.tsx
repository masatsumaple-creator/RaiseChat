// @vitest-environment jsdom
import type {
  ChannelResponse,
  MessageResponse,
  ThreadSummary,
  WorkspaceResponse,
} from '@raisechat/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { resetViewState } from '../chat/view-state';
import { json, mockApi, type Handler } from '../test/mock-api';
import { ChannelNav } from './ChannelNav';
import { ChannelPage } from './ChannelPage';
import { ThreadsPage } from './ThreadsPage';
import { WorkspaceShell } from './WorkspaceShell';

const ME = { id: 'u1', username: 'taro', displayName: '太郎', statusText: '', avatarUrl: null };
const WS: WorkspaceResponse = { id: 'ws1', name: '部屋', role: 'member' };

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  resetViewState();
  Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });
});

function channel(
  id: string,
  name: string,
  unreadCount = 0,
  mentionCount = 0,
  extra: Partial<ChannelResponse> = {},
): ChannelResponse {
  return {
    id,
    workspaceId: 'ws1',
    type: 'public',
    name,
    isDefault: false,
    createdBy: 'u9',
    peer: null,
    unreadCount,
    mentionCount,
    muted: false,
    ...extra,
  };
}

describe('サイドバーのバッジ(FR-401、402)', () => {
  function renderNav(channels: ChannelResponse[], threadUnreadCount = 0) {
    render(
      <MemoryRouter>
        <ChannelNav
          workspace={WS}
          channels={channels}
          currentChannelId={undefined}
          threadUnreadCount={threadUnreadCount}
        />
      </MemoryRouter>,
    );
  }
  const link = (name: RegExp | string) => screen.getByRole('link', { name });

  it('未読があるチャンネルは、太字(unread)で、未読数のバッジが付く。未読がなければ、バッジも太字もない', () => {
    renderNav([channel('c1', 'general', 3), channel('c2', '雑談', 0)]);
    const unread = link(/general/);
    expect(unread.className).toBe('unread');
    expect(within(unread).getByRole('img', { name: '未読 3 件' }).textContent).toBe('3');
    const read = link(/雑談/);
    expect(read.className).toBe('');
    expect(read.textContent).toBe('# 雑談');
  });

  it('99 を超えたら 99+(メンションも)。メンション数は、強調して、未読数とは別に出る', () => {
    renderNav([channel('c1', 'general', 250, 120), channel('c2', '雑談', 0, 2)]);
    const a = link(/general/);
    expect(within(a).getByRole('img', { name: '未読 250 件' }).textContent).toBe('99+');
    const mention = within(a).getByRole('img', { name: 'メンション 120 件' });
    expect(mention.textContent).toBe('@99+');
    expect(mention.className).toContain('badge-mention');
    // メンションだけでも、太字
    const b = link(/雑談/);
    expect(b.className).toBe('unread');
    expect(within(b).queryByRole('img', { name: /未読/ })).toBeNull();
    expect(within(b).getByRole('img', { name: 'メンション 2 件' }).textContent).toBe('@2');
  });

  it('DM にも、同じバッジが付く', () => {
    renderNav([
      channel('d1', '', 4, 1, {
        type: 'dm',
        name: null,
        peer: { id: 'u9', username: 'hanako', displayName: '花子', avatarUrl: null },
      }),
    ]);
    const dm = within(screen.getByRole('navigation', { name: 'ダイレクトメッセージ' })).getByRole(
      'link',
      { name: /花子/ },
    );
    expect(dm.className).toBe('unread');
    expect(within(dm).getByRole('img', { name: '未読 4 件' })).toBeTruthy();
    expect(within(dm).getByRole('img', { name: 'メンション 1 件' })).toBeTruthy();
  });

  it('「スレッド」の項目: 未読のスレッドの返信があれば、バッジと太字。なければ、バッジなし', () => {
    renderNav([channel('c1', 'general')], 5);
    const threads = screen.getByRole('link', { name: /スレッド/ });
    expect(threads.getAttribute('href')).toBe('/w/ws1/threads');
    expect(threads.className).toBe('unread');
    expect(within(threads).getByRole('img', { name: '未読 5 件' })).toBeTruthy();
    cleanup();
    renderNav([channel('c1', 'general')], 0);
    const none = screen.getByRole('link', { name: 'スレッド' });
    expect(none.className).toBe('');
    expect(none.textContent).toBe('スレッド');
  });
});

describe('ThreadsPage(スレッドの一覧。FR-401)', () => {
  const t = (rootId: number, extra: Partial<ThreadSummary> = {}): ThreadSummary => ({
    rootId,
    channelId: 'c1',
    channelType: 'public',
    channelName: 'general',
    peerName: null,
    rootBody: `親 ${rootId}`,
    rootAuthor: { id: 'u9', username: 'hanako', displayName: '花子', avatarUrl: null },
    replyCount: 2,
    unreadCount: 0,
    lastReplyId: 10,
    channelMuted: false,
    ...extra,
  });

  function renderThreads(routes: Record<string, Handler>) {
    mockApi({
      'GET /api/me': () => json(200, ME),
      'GET /api/workspaces': () => json(200, [WS]),
      'GET /api/workspaces/ws1': () => json(200, WS),
      'GET /api/workspaces/ws1/channels': () => json(200, []),
      ...routes,
    });
    render(
      <QueryClientProvider client={new QueryClient()}>
        <MemoryRouter initialEntries={['/w/ws1/threads']}>
          <Routes>
            <Route path="/w/:wsId" element={<WorkspaceShell />}>
              <Route path="threads" element={<ThreadsPage />} />
            </Route>
          </Routes>
        </MemoryRouter>
      </QueryClientProvider>,
    );
  }

  it('参加しているスレッドを、チャンネル・親の投稿者と抜粋・返信数つきで一覧する。未読があるものは、太字とバッジ。選ぶと、スレッドのパネルを開く URL', async () => {
    renderThreads({
      'GET /api/workspaces/ws1/threads': () =>
        json(200, [
          t(2, { unreadCount: 3 }),
          t(1, { channelType: 'dm', channelName: null, peerName: '次郎' }),
        ]),
    });
    const list = await screen.findByRole('list', { name: '参加しているスレッド' });
    const items = within(list).getAllByRole('listitem');
    expect(items).toHaveLength(2);
    const first = within(items[0]!).getByRole('link');
    expect(first.getAttribute('href')).toBe('/w/ws1/c/c1?thread=2');
    expect(first.className).toBe('unread');
    expect(first.textContent).toContain('# general');
    expect(first.textContent).toContain('花子: 親 2');
    expect(first.textContent).toContain('返信 2 件');
    expect(within(first).getByRole('img', { name: '未読 3 件' })).toBeTruthy();
    const second = within(items[1]!).getByRole('link');
    expect(second.className).toBe('');
    expect(second.textContent).toContain('@ 次郎');
  });

  it('親が削除済みなら、その旨を出す。長い本文は、省略する。0 件なら、案内を出す', async () => {
    renderThreads({
      'GET /api/workspaces/ws1/threads': () =>
        json(200, [
          t(1, { rootBody: null, rootAuthor: null }),
          t(2, { rootBody: 'あ'.repeat(200) }),
        ]),
    });
    expect(await screen.findByText('このメッセージは、削除されました。')).toBeTruthy();
    expect(screen.getByText(/あ{80}…/)).toBeTruthy();
    cleanup();
    renderThreads({ 'GET /api/workspaces/ws1/threads': () => json(200, []) });
    expect(await screen.findByText('参加しているスレッドは、まだ、ありません。')).toBeTruthy();
  });
});

describe('既読にするタイミング(FR-401。設計書 §12 の決めること(1))', () => {
  const message = (id: number, body: string, authorId = 'u9'): MessageResponse => ({
    id,
    channelId: 'c1',
    author: { id: authorId, username: authorId, displayName: `名前${authorId}`, avatarUrl: null },
    body,
    createdAt: '2026-01-01T09:00:00.000Z',
    parentId: null,
    editedAt: null,
    replyCount: 0,
    reactions: [],
    mentions: [],
    attachments: [],
    deleted: false,
  });

  function renderChannel(routes: Record<string, Handler>, initial = '/w/ws1/c/c1') {
    const api = mockApi({
      'GET /api/me': () => json(200, ME),
      'GET /api/workspaces': () => json(200, [WS]),
      'GET /api/workspaces/ws1': () => json(200, WS),
      'GET /api/workspaces/ws1/channels': () => json(200, [channel('c1', 'general', 3, 1)]),
      'GET /api/channels/c1/members': () => json(200, []),
      'GET /api/workspaces/ws1/threads': () => json(200, []),
      ...routes,
    });
    render(
      <QueryClientProvider client={new QueryClient()}>
        <MemoryRouter initialEntries={[initial]}>
          <Routes>
            <Route path="/w/:wsId" element={<WorkspaceShell />}>
              <Route path="c/:chId" element={<ChannelPage />} />
            </Route>
          </Routes>
        </MemoryRouter>
      </QueryClientProvider>,
    );
    return api;
  }
  const page =
    (...messages: MessageResponse[]) =>
    () =>
      json(200, { messages, nextCursor: null });
  const READ = 'POST /api/channels/c1/read';

  it('チャンネルを開いて、最新まで見えているとき、見た中で最新のメッセージの ID で既読にする。サイドバーの未読が消える', async () => {
    const api = renderChannel({
      'GET /api/channels/c1/messages': page(message(3, '三'), message(2, '二'), message(1, '一')),
      [READ]: ({ body }) => {
        expect(body).toEqual({ messageId: 3 });
        return json(200, { lastReadMessageId: 3, unreadCount: 0, mentionCount: 0 });
      },
    });
    const nav = await screen.findByRole('navigation', { name: 'チャンネル' });
    await waitFor(() => expect(api.calls).toContain(READ));
    await waitFor(() => expect(within(nav).queryByRole('img', { name: /未読/ })).toBeNull());
    expect(within(nav).queryByRole('img', { name: /メンション/ })).toBeNull();
    expect(api.calls.filter((c) => c === READ)).toHaveLength(1);
  });

  it('タブが見えていない間は、既読にしない。見えるようになったら、既読にする', async () => {
    Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true });
    const api = renderChannel({
      'GET /api/channels/c1/messages': page(message(3, '三')),
      [READ]: () => json(200, { lastReadMessageId: 3, unreadCount: 0, mentionCount: 0 }),
    });
    await screen.findByText('三');
    await new Promise((r) => setTimeout(r, 50));
    expect(api.calls).not.toContain(READ);
    Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });
    act(() => {
      document.dispatchEvent(new Event('visibilitychange'));
    });
    await waitFor(() => expect(api.calls).toContain(READ));
  });

  it('既読にするのに失敗しても、画面は、そのまま(未読は残る)', async () => {
    const api = renderChannel({
      'GET /api/channels/c1/messages': page(message(3, '三')),
      [READ]: () => json(500, { code: 'internal_error', message: 'エラー' }),
    });
    const nav = await screen.findByRole('navigation', { name: 'チャンネル' });
    await waitFor(() => expect(api.calls).toContain(READ));
    expect(within(nav).getByRole('img', { name: '未読 3 件' })).toBeTruthy();
  });

  it('スレッドのパネルを開くと、見た中で最新の返信の ID で、スレッドを既読にする', async () => {
    const reply = (id: number) => ({ ...message(id, `返信 ${id}`), parentId: 1 });
    const api = renderChannel(
      {
        'GET /api/channels/c1/messages': page({ ...message(1, '親'), replyCount: 2 }),
        [READ]: () => json(200, { lastReadMessageId: 1, unreadCount: 0, mentionCount: 1 }),
        'GET /api/workspaces/ws1/threads': () =>
          json(200, [
            {
              rootId: 1,
              channelId: 'c1',
              channelType: 'public',
              channelName: 'general',
              peerName: null,
              rootBody: '親',
              rootAuthor: null,
              replyCount: 2,
              unreadCount: 2,
              lastReplyId: 12,
            },
          ]),
        'GET /api/messages/1/replies': () =>
          json(200, {
            parent: { ...message(1, '親'), replyCount: 2 },
            replies: [reply(11), reply(12)],
            nextCursor: null,
          }),
        'POST /api/messages/1/thread/read': ({ body }) => {
          expect(body).toEqual({ messageId: 12 });
          return json(200, { lastReadMessageId: 12, unreadCount: 0, mentionCount: 0 });
        },
      },
      '/w/ws1/c/c1?thread=1',
    );
    await waitFor(() => expect(api.calls).toContain('POST /api/messages/1/thread/read'));
    // 「スレッド」の項目の未読バッジが、消える
    const threads = await screen.findByRole('link', { name: /スレッド/ });
    await waitFor(() => expect(within(threads).queryByRole('img', { name: /未読/ })).toBeNull());
  });

  it('スレッドの返信が 1 つもないとき(すべて削除済み)は、スレッドの既読を呼ばない', async () => {
    const api = renderChannel(
      {
        'GET /api/channels/c1/messages': page({ ...message(1, '親'), replyCount: 0 }),
        [READ]: () => json(200, { lastReadMessageId: 1, unreadCount: 0, mentionCount: 0 }),
        'GET /api/messages/1/replies': () =>
          json(200, { parent: message(1, '親'), replies: [], nextCursor: null }),
      },
      '/w/ws1/c/c1?thread=1',
    );
    await screen.findByRole('complementary', { name: 'スレッド' });
    await waitFor(() => expect(api.calls).toContain(READ));
    expect(api.calls).not.toContain('POST /api/messages/1/thread/read');
  });
});
