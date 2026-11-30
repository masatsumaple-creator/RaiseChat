// @vitest-environment jsdom
import type { ChannelResponse, WorkspaceResponse } from '@raisechat/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { afterEach, describe, expect, it } from 'vitest';
import { json, mockApi, type Handler } from '../test/mock-api';
import { ChannelNav } from './ChannelNav';
import { ChannelPage } from './ChannelPage';
import { WorkspaceShell } from './WorkspaceShell';

const ME = { id: 'u1', username: 'taro', displayName: '太郎', statusText: '', avatarUrl: null };
const WS: WorkspaceResponse = { id: 'ws1', name: '部屋', role: 'member' };

afterEach(cleanup);

function channel(id: string, name: string, extra: Partial<ChannelResponse> = {}): ChannelResponse {
  return {
    id,
    workspaceId: 'ws1',
    type: 'public',
    name,
    isDefault: false,
    createdBy: 'u9',
    peer: null,
    unreadCount: 0,
    mentionCount: 0,
    muted: false,
    ...extra,
  };
}

describe('サイドバーのミュートの表示(FR-403)', () => {
  function renderNav(channels: ChannelResponse[]) {
    render(
      <MemoryRouter>
        <ChannelNav workspace={WS} channels={channels} currentChannelId={undefined} />
      </MemoryRouter>,
    );
  }

  it('ミュート中: 薄く(muted)、ミュートの印が付き、未読数のバッジと太字が出ない。ミュートでないものは、変わらない', () => {
    renderNav([
      channel('c1', 'general', { muted: true, unreadCount: 5 }),
      channel('c2', '雑談', { unreadCount: 2 }),
    ]);
    const muted = screen.getByRole('link', { name: /general/ });
    expect(muted.className).toBe('muted');
    expect(within(muted).getByRole('img', { name: 'ミュート中' })).toBeTruthy();
    expect(within(muted).queryByRole('img', { name: /未読/ })).toBeNull();
    const normal = screen.getByRole('link', { name: /雑談/ });
    expect(normal.className).toBe('unread');
    expect(within(normal).queryByRole('img', { name: 'ミュート中' })).toBeNull();
    expect(within(normal).getByRole('img', { name: '未読 2 件' })).toBeTruthy();
  });

  it('ミュート中でも、メンション数のバッジは出る(太字も)。未読数のバッジは、出ない', () => {
    renderNav([channel('c1', 'general', { muted: true, unreadCount: 5, mentionCount: 2 })]);
    const link = screen.getByRole('link', { name: /general/ });
    expect(link.className).toBe('unread muted');
    expect(within(link).getByRole('img', { name: 'メンション 2 件' }).textContent).toBe('@2');
    expect(within(link).queryByRole('img', { name: /未読/ })).toBeNull();
  });

  it('DM も、同じ', () => {
    renderNav([
      channel('d1', '', {
        type: 'dm',
        name: null,
        muted: true,
        unreadCount: 3,
        peer: { id: 'u9', username: 'hanako', displayName: '花子', avatarUrl: null },
      }),
    ]);
    const dm = within(screen.getByRole('navigation', { name: 'ダイレクトメッセージ' })).getByRole(
      'link',
      { name: /花子/ },
    );
    expect(dm.className).toBe('muted');
    expect(within(dm).queryByRole('img', { name: /未読/ })).toBeNull();
  });
});

describe('ヘッダーのミュートの切り替え(FR-403)', () => {
  function renderChannel(routes: Record<string, Handler>) {
    const api = mockApi({
      'GET /api/me': () => json(200, ME),
      'GET /api/workspaces': () => json(200, [WS]),
      'GET /api/workspaces/ws1': () => json(200, WS),
      'GET /api/workspaces/ws1/threads': () => json(200, []),
      'GET /api/channels/c2/messages': () => json(200, { messages: [], nextCursor: null }),
      'GET /api/channels/c2/members': () => json(200, []),
      ...routes,
    });
    render(
      <QueryClientProvider client={new QueryClient()}>
        <MemoryRouter initialEntries={['/w/ws1/c/c2']}>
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

  it('「ミュートする」で API を呼ぶと、サイドバーがミュート表示になり、ボタンが「ミュートを解除」に変わる。もう一度押すと、戻る', async () => {
    let muted = false;
    const bodies: unknown[] = [];
    renderChannel({
      'GET /api/workspaces/ws1/channels': () =>
        json(200, [channel('c2', '雑談', { muted, unreadCount: 3 })]),
      'PATCH /api/channels/c2/me': ({ body }) => {
        bodies.push(body);
        muted = (body as { muted: boolean }).muted;
        return json(200, { muted });
      },
    });
    fireEvent.click(await screen.findByRole('button', { name: 'ミュートする' }));
    const nav = screen.getByRole('navigation', { name: 'チャンネル' });
    expect(await within(nav).findByRole('img', { name: 'ミュート中' })).toBeTruthy();
    expect(within(nav).queryByRole('img', { name: /未読/ })).toBeNull();

    fireEvent.click(await screen.findByRole('button', { name: 'ミュートを解除' }));
    expect(await screen.findByRole('button', { name: 'ミュートする' })).toBeTruthy();
    expect(within(nav).queryByRole('img', { name: 'ミュート中' })).toBeNull();
    // 解除すると、サーバーの未読数が、また出る
    expect(within(nav).getByRole('img', { name: '未読 3 件' })).toBeTruthy();
    expect(bodies).toEqual([{ muted: true }, { muted: false }]);
  });

  it('既定のチャンネルにも、切り替えが出る。失敗したときは、エラーを示し、状態は変わらない', async () => {
    renderChannel({
      'GET /api/workspaces/ws1/channels': () =>
        json(200, [channel('c2', 'general', { isDefault: true })]),
      'PATCH /api/channels/c2/me': () => json(500, { code: 'internal', message: '失敗しました' }),
    });
    fireEvent.click(await screen.findByRole('button', { name: 'ミュートする' }));
    expect(await screen.findByRole('alert')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'ミュートする' })).toBeTruthy();
  });
});
