// @vitest-environment jsdom
import type { WorkspaceResponse } from '@raisechat/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { apiError, json, mockApi, type Handler } from '../test/mock-api';
import { WorkspaceHome } from './WorkspaceHome';
import { WorkspaceShell } from './WorkspaceShell';

const ME = {
  id: 'u1',
  username: 'owner',
  displayName: 'オーナー',
  statusText: '',
  avatarUrl: null,
};
const OWNER_WS: WorkspaceResponse = { id: 'ws1', name: '部屋', role: 'owner' };
const MEMBER_WS: WorkspaceResponse = { ...OWNER_WS, role: 'member' };

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const member = (id: string, name: string, role: 'owner' | 'member' = 'member') => ({
  id,
  username: name,
  displayName: name,
  statusText: '',
  avatarUrl: null,
  role,
});

function renderMembers(workspace: WorkspaceResponse, routes: Record<string, Handler>) {
  const api = mockApi({
    'GET /api/me': () => json(200, ME),
    'GET /api/workspaces': () => json(200, [workspace]),
    'GET /api/workspaces/ws1': () => json(200, workspace),
    'GET /api/workspaces/ws1/channels': () => json(200, []),
    'GET /api/workspaces/ws1/members': () =>
      json(200, [member('u1', 'オーナー', 'owner'), member('u2', '花子'), member('u3', '次郎')]),
    ...routes,
  });
  render(
    <QueryClientProvider client={new QueryClient()}>
      <MemoryRouter initialEntries={['/w/ws1/members']}>
        <Routes>
          <Route path="/w/:wsId" element={<WorkspaceShell />}>
            <Route path="members" element={<WorkspaceHome />} />
          </Route>
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );
  return api;
}

/** メンバー一覧の、行の名前(操作のボタンの文字は含めない) */
function memberRows() {
  return within(screen.getByRole('list', { name: 'メンバー' }))
    .getAllByRole('listitem')
    .map((li) => li.firstChild?.textContent ?? '');
}

const owned = {
  'GET /api/workspaces/ws1/kicked': () =>
    json(200, [{ id: 'u8', username: 'taro', displayName: '太郎', avatarUrl: null }]),
  'GET /api/workspaces/ws1/channels/admin': () =>
    json(200, [
      { id: 'c1', type: 'public', name: 'general', isDefault: true },
      { id: 'c2', type: 'public', name: '雑談', isDefault: false },
      { id: 'c3', type: 'private', name: 'ひみつ', isDefault: false },
    ]),
};

describe('メンバー管理(オーナーの操作。FR-302、303、304)', () => {
  it('メンバーには、キック・解除・削除の操作は出ない(キック済み・チャンネル管理も出ない)', async () => {
    renderMembers(MEMBER_WS, {});
    await waitFor(() => expect(memberRows()).toHaveLength(3));
    expect(screen.queryByRole('button', { name: /キック/ })).toBeNull();
    expect(screen.queryByText('キック済みのユーザー')).toBeNull();
    expect(screen.queryByText('チャンネルの管理')).toBeNull();
  });

  it('オーナーには、オーナー自身(と、ほかのオーナー)以外に、キックの操作が出る', async () => {
    renderMembers(OWNER_WS, owned);
    await screen.findByRole('button', { name: '花子 をキック' });
    const list = screen.getByRole('list', { name: 'メンバー' });
    const labels = within(list)
      .getAllByRole('button')
      .map((b) => b.textContent);
    expect(labels).toEqual(['花子 をキック', '次郎 をキック']);
  });

  it('キック: 確認してから実行し、成功したら、メンバー一覧と、キック済みの一覧を取り直す。キャンセルでは、何も起きない', async () => {
    let kicked = false;
    const api = renderMembers(OWNER_WS, {
      ...owned,
      'GET /api/workspaces/ws1/members': () =>
        json(
          200,
          kicked
            ? [member('u1', 'オーナー', 'owner'), member('u3', '次郎')]
            : [member('u1', 'オーナー', 'owner'), member('u2', '花子'), member('u3', '次郎')],
        ),
      'POST /api/workspaces/ws1/members/u2/kick': () => {
        kicked = true;
        return new Response(null, { status: 204 });
      },
    });
    await screen.findByRole('button', { name: '花子 をキック' });
    // キャンセル
    fireEvent.click(screen.getByRole('button', { name: '花子 をキック' }));
    expect(screen.getByRole('alertdialog').textContent).toContain('花子 をキックしますか?');
    fireEvent.click(screen.getByRole('button', { name: 'キャンセル' }));
    expect(api.calls).not.toContain('POST /api/workspaces/ws1/members/u2/kick');
    // 実行
    fireEvent.click(screen.getByRole('button', { name: '花子 をキック' }));
    fireEvent.click(screen.getByRole('button', { name: 'キックする' }));
    // 確認の表示が閉じて、取り直した一覧から、花子がいなくなる
    await waitFor(() => expect(memberRows().some((t) => t.includes('花子'))).toBe(false));
    expect(api.calls).toContain('POST /api/workspaces/ws1/members/u2/kick');
  });

  it('キックに失敗したら、エラーを示す(メンバーは、そのまま)', async () => {
    renderMembers(OWNER_WS, {
      ...owned,
      'POST /api/workspaces/ws1/members/u2/kick': () =>
        apiError(400, 'cannot_kick_owner', 'キックできません。'),
    });
    await screen.findByRole('button', { name: '花子 をキック' });
    fireEvent.click(screen.getByRole('button', { name: '花子 をキック' }));
    fireEvent.click(screen.getByRole('button', { name: 'キックする' }));
    expect((await screen.findByRole('alert')).textContent).toBe('キックできません。');
    expect(memberRows().some((t) => t.includes('花子'))).toBe(true);
  });

  it('キック済みの一覧と、解除(確認つき)。解除すると、一覧を取り直す', async () => {
    let released = false;
    const api = renderMembers(OWNER_WS, {
      ...owned,
      'GET /api/workspaces/ws1/kicked': () =>
        json(
          200,
          released ? [] : [{ id: 'u8', username: 'taro', displayName: '太郎', avatarUrl: null }],
        ),
      'DELETE /api/workspaces/ws1/kicked/u8': () => {
        released = true;
        return new Response(null, { status: 204 });
      },
    });
    const list = await screen.findByRole('list', { name: 'キック済み' });
    expect(within(list).getByText(/太郎/)).toBeTruthy();
    fireEvent.click(within(list).getByRole('button', { name: 'キックを解除' }));
    expect(screen.getByRole('alertdialog').textContent).toContain('再参加できます');
    fireEvent.click(screen.getByRole('button', { name: '解除する' }));
    expect(await screen.findByText('キック済みのユーザーは、いません。')).toBeTruthy();
    expect(api.calls).toContain('DELETE /api/workspaces/ws1/kicked/u8');
  });

  it('チャンネル管理: プライベートも名前だけ出る。既定チャンネルには、削除の操作が出ない', async () => {
    renderMembers(OWNER_WS, owned);
    const list = await screen.findByRole('list', { name: 'チャンネル' });
    const items = within(list).getAllByRole('listitem');
    expect(items.map((li) => li.textContent)).toEqual([
      expect.stringContaining('# general(既定)'),
      expect.stringContaining('# 雑談'),
      expect.stringContaining('🔒 ひみつ'),
    ]);
    expect(within(items[0]!).queryByRole('button')).toBeNull();
    expect(within(items[1]!).getByRole('button', { name: '雑談 を削除' })).toBeTruthy();
    expect(within(items[2]!).getByRole('button', { name: 'ひみつ を削除' })).toBeTruthy();
  });

  it('チャンネルの削除: 確認(対象の名前つき)をしてから実行する。キャンセルでは、何も起きない。成功したら、一覧を取り直す', async () => {
    let deleted = false;
    const api = renderMembers(OWNER_WS, {
      ...owned,
      'GET /api/workspaces/ws1/channels/admin': () =>
        json(200, [
          { id: 'c1', type: 'public', name: 'general', isDefault: true },
          ...(deleted ? [] : [{ id: 'c2', type: 'public', name: '雑談', isDefault: false }]),
        ]),
      'DELETE /api/channels/c2': () => {
        deleted = true;
        return new Response(null, { status: 204 });
      },
    });
    await screen.findByRole('button', { name: '雑談 を削除' });
    fireEvent.click(screen.getByRole('button', { name: '雑談 を削除' }));
    expect(screen.getByRole('alertdialog').textContent).toContain(
      'チャンネル「雑談」を削除しますか?',
    );
    fireEvent.click(screen.getByRole('button', { name: 'キャンセル' }));
    expect(api.calls).not.toContain('DELETE /api/channels/c2');
    fireEvent.click(screen.getByRole('button', { name: '雑談 を削除' }));
    fireEvent.click(screen.getByRole('button', { name: '削除する' }));
    await waitFor(() => expect(screen.queryByText(/雑談/)).toBeNull());
    expect(api.calls).toContain('DELETE /api/channels/c2');
  });
});
