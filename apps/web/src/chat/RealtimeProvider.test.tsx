// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { Link, MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setLastWorkspace } from '../auth/last-workspace';
import { RealtimeProvider, useNotice } from './realtime';
import { resetViewState, setChannelAtLatest } from './view-state';

/** socket.io-client の代わり。接続の数を数え、サーバーからのイベントを、テストから流せる */
const sockets: Array<{
  handlers: Record<string, (...args: unknown[]) => void>;
  disconnect: ReturnType<typeof vi.fn>;
}> = [];
vi.mock('socket.io-client', () => ({
  io: vi.fn(() => {
    const socket = {
      handlers: {} as Record<string, (...args: unknown[]) => void>,
      disconnect: vi.fn(),
      connect: vi.fn(),
      on(event: string, fn: (...args: unknown[]) => void) {
        socket.handlers[event] = fn;
      },
    };
    sockets.push(socket);
    return socket;
  }),
}));

beforeEach(() => {
  sockets.length = 0;
  localStorage.clear();
});
afterEach(cleanup);

function Where() {
  return <p data-testid="where">{useLocation().pathname}</p>;
}
function Notice() {
  const { notice } = useNotice();
  return <p data-testid="notice">{notice ?? ''}</p>;
}

function renderAt(path: string) {
  render(
    <QueryClientProvider client={new QueryClient()}>
      <MemoryRouter initialEntries={[path]}>
        <RealtimeProvider>
          <Where />
          <Notice />
          <nav>
            <Link to="/w/ws1/c/c2">別のチャンネル</Link>
            <Link to="/w/ws1/members">メンバー</Link>
          </nav>
          <Routes>
            <Route path="*" element={null} />
          </Routes>
        </RealtimeProvider>
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

describe('RealtimeProvider', () => {
  it('画面を移動しても、WebSocket をつなぎ直さない(つなぎ直すと、その間のイベントを失う)', () => {
    renderAt('/w/ws1/c/c1');
    expect(sockets).toHaveLength(1);
    fireEvent.click(screen.getByRole('link', { name: '別のチャンネル' }));
    fireEvent.click(screen.getByRole('link', { name: 'メンバー' }));
    fireEvent.click(screen.getByRole('link', { name: '別のチャンネル' }));
    expect(screen.getByTestId('where').textContent).toBe('/w/ws1/c/c2');
    expect(sockets).toHaveLength(1);
    expect(sockets[0]!.disconnect).not.toHaveBeenCalled();
  });

  it('キックされたとき: そのワークスペースの画面にいるなら、ホームへ移り、案内を出す', () => {
    renderAt('/w/ws1/c/c1');
    setLastWorkspace('ws1');
    act(() => sockets[0]!.handlers['workspace:removed']!({ workspaceId: 'ws1' }));
    expect(screen.getByTestId('where').textContent).toBe('/');
    expect(screen.getByTestId('notice').textContent).toBe('ワークスペースから、外されました。');
  });

  it('別のワークスペースの画面にいるときは、移らない(案内だけ)。移動のあとの位置を、見て判断する', () => {
    renderAt('/w/ws2/c/c1');
    act(() => sockets[0]!.handlers['workspace:removed']!({ workspaceId: 'ws1' }));
    expect(screen.getByTestId('where').textContent).toBe('/w/ws2/c/c1');
    // ws1 の画面へ移動したあとに、同じイベントが届いたら、いまの位置で判断して、ホームへ移す(古い位置ではなく)
    fireEvent.click(screen.getByRole('link', { name: '別のチャンネル' }));
    expect(screen.getByTestId('where').textContent).toBe('/w/ws1/c/c2');
    act(() => sockets[0]!.handlers['workspace:removed']!({ workspaceId: 'ws1' }));
    expect(screen.getByTestId('where').textContent).toBe('/');
  });

  it('チャンネルが削除されたとき: そのチャンネルを開いているなら、先頭へ移り、案内を出す。別のチャンネルなら、何もしない', () => {
    renderAt('/w/ws1/c/c1');
    act(() => sockets[0]!.handlers['channel:deleted']!({ channelId: 'c9', workspaceId: 'ws1' }));
    expect(screen.getByTestId('where').textContent).toBe('/w/ws1/c/c1');
    expect(screen.getByTestId('notice').textContent).toBe('');
    act(() => sockets[0]!.handlers['channel:deleted']!({ channelId: 'c1', workspaceId: 'ws1' }));
    expect(screen.getByTestId('where').textContent).toBe('/w/ws1');
    expect(screen.getByTestId('notice').textContent).toBe('チャンネルは、削除されました。');
  });
});

describe('RealtimeProvider: メンションのブラウザの通知(FR-402)', () => {
  /** window.Notification の代わり。作られた通知を、記録する */
  function stubNotification(permission: NotificationPermission) {
    const created: Array<{
      title: string;
      options?: { body?: string; tag?: string };
      onclick: (() => void) | null;
    }> = [];
    class FakeNotification {
      static permission = permission;
      static requestPermission = vi.fn(async () => permission);
      onclick: (() => void) | null = null;
      close = vi.fn();
      constructor(
        readonly title: string,
        readonly options?: { body?: string; tag?: string },
      ) {
        created.push(this);
      }
    }
    vi.stubGlobal('Notification', FakeNotification);
    return created;
  }

  function renderWithChannels(path: string) {
    const client = new QueryClient();
    client.setQueryData(
      ['channels', 'ws1'],
      [
        {
          id: 'c1',
          workspaceId: 'ws1',
          type: 'public',
          name: 'general',
          isDefault: false,
          createdBy: null,
          peer: null,
          unreadCount: 0,
          mentionCount: 0,
        },
      ],
    );
    render(
      <QueryClientProvider client={client}>
        <MemoryRouter initialEntries={[path]}>
          <RealtimeProvider>
            <Where />
          </RealtimeProvider>
        </MemoryRouter>
      </QueryClientProvider>,
    );
  }
  const mention = { messageId: 7, channelId: 'c1', workspaceId: 'ws1' };

  afterEach(() => {
    vi.unstubAllGlobals();
    resetViewState();
    Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });
  });

  it('許可されていて、そのチャンネルを見ていないときは、通知を出す(本文は出さず、チャンネル名だけ)。押すと、そのチャンネルへ移る', () => {
    const created = stubNotification('granted');
    renderWithChannels('/w/ws1/members');
    act(() => sockets[0]!.handlers['mention:created']!(mention));
    expect(created).toHaveLength(1);
    expect(created[0]).toMatchObject({
      title: 'メンションされました',
      options: { body: '# general', tag: 'mention-7' },
    });
    act(() => created[0]!.onclick!());
    expect(screen.getByTestId('where').textContent).toBe('/w/ws1/c/c1');
  });

  it('そのチャンネルの最新を見ている(タブが見えている)ときは、通知しない。タブが隠れていれば、出す', () => {
    const created = stubNotification('granted');
    renderWithChannels('/w/ws1/c/c1');
    setChannelAtLatest('c1', true);
    act(() => sockets[0]!.handlers['mention:created']!(mention));
    expect(created).toHaveLength(0);
    Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true });
    act(() => sockets[0]!.handlers['mention:created']!({ ...mention, messageId: 8 }));
    expect(created).toHaveLength(1);
  });

  it('許可されていない(未決定・拒否)・未対応のブラウザでは、通知しない(何も起きず、落ちない)', () => {
    for (const permission of ['default', 'denied'] as const) {
      const created = stubNotification(permission);
      renderWithChannels('/w/ws1/members');
      act(() => sockets[sockets.length - 1]!.handlers['mention:created']!(mention));
      expect(created, permission).toHaveLength(0);
      cleanup();
    }
    vi.stubGlobal('Notification', undefined);
    delete (window as unknown as { Notification?: unknown }).Notification;
    renderWithChannels('/w/ws1/members');
    expect(() =>
      act(() => sockets[sockets.length - 1]!.handlers['mention:created']!(mention)),
    ).not.toThrow();
  });
});

describe('RealtimeProvider: 接続のたびの取り直し(設計書 §6.5)', () => {
  function renderWithClient() {
    const client = new QueryClient();
    const invalidated = vi.spyOn(client, 'invalidateQueries');
    render(
      <QueryClientProvider client={client}>
        <MemoryRouter initialEntries={['/w/ws1/c/c1']}>
          <RealtimeProvider>
            <p>画面</p>
          </RealtimeProvider>
        </MemoryRouter>
      </QueryClientProvider>,
    );
    const keys = () => invalidated.mock.calls.map((c) => JSON.stringify(c[0]?.queryKey));
    return { client, invalidated, keys };
  }

  it('初回の接続でも、一覧とメッセージを、REST で取り直す(画面を開いて取ってから、接続が確立するまでの変化を、取りこぼさない)', () => {
    const { invalidated, keys } = renderWithClient();
    expect(invalidated).not.toHaveBeenCalled(); // 接続の前は、何もしない
    act(() => sockets[0]!.handlers.connect!());
    for (const key of ['workspaces', 'channels', 'threads', 'messages', 'replies']) {
      expect(keys()).toContain(JSON.stringify([key]));
    }
  });

  it('再接続でも、同じく、取り直す', () => {
    const { invalidated } = renderWithClient();
    act(() => sockets[0]!.handlers.connect!());
    const first = invalidated.mock.calls.length;
    act(() => sockets[0]!.handlers.disconnect!('transport close'));
    act(() => sockets[0]!.handlers.connect!());
    expect(invalidated.mock.calls.length).toBe(first * 2);
  });
});
