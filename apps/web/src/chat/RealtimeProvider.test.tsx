// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { Link, MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setLastWorkspace } from '../auth/last-workspace';
import { RealtimeProvider, useNotice } from './realtime';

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
