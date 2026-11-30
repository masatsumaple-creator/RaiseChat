// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { apiError, json, mockApi } from '../test/mock-api';
import { PublicOnly, RequireAuth } from './guards';
import { PendingRecoveryProvider, usePendingRecovery } from './pending-recovery';

const ME = { id: 'u1', username: 'taro', displayName: '太郎', statusText: '', avatarUrl: null };

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function Where() {
  const l = useLocation();
  return <p data-testid="where">{`${l.pathname}${l.search}`}</p>;
}

/** 保存の確認が済んでいない状態を、つくるボタン */
function SetPending() {
  const { setPending } = usePendingRecovery();
  return (
    <button type="button" onClick={() => setPending({ user: ME, recoveryCode: 'AAAA-BBBB' })}>
      保留
    </button>
  );
}

function renderAt(path: string) {
  render(
    <QueryClientProvider client={new QueryClient()}>
      <PendingRecoveryProvider>
        <MemoryRouter initialEntries={[path]}>
          <Where />
          <SetPending />
          <Routes>
            <Route element={<RequireAuth />}>
              <Route path="/" element={<p>ホーム</p>} />
              <Route path="/w/:id" element={<p>ワークスペース</p>} />
            </Route>
            <Route element={<PublicOnly />}>
              <Route path="/login" element={<p>ログイン画面</p>} />
              <Route path="/register" element={<p>登録画面</p>} />
            </Route>
          </Routes>
        </MemoryRouter>
      </PendingRecoveryProvider>
    </QueryClientProvider>,
  );
}

describe('RequireAuth(ログイン済みの人だけ)', () => {
  it('ログイン済みなら、画面を表示する', async () => {
    mockApi({ 'GET /api/me': () => json(200, ME) });
    renderAt('/w/abc');
    expect(await screen.findByText('ワークスペース')).toBeTruthy();
  });

  it('未ログイン(401)なら、/login へ移る(画面の内容は、見せない)', async () => {
    mockApi({ 'GET /api/me': () => apiError(401, 'unauthorized') });
    renderAt('/w/abc');
    expect(await screen.findByText('ログイン画面')).toBeTruthy();
    expect(screen.queryByText('ワークスペース')).toBeNull();
    expect(screen.getByTestId('where').textContent).toBe('/login');
  });

  it('状態の取得中は、どちらの画面も出さず、読み込み中を示す', async () => {
    mockApi({ 'GET /api/me': () => new Promise<Response>(() => undefined) });
    renderAt('/');
    expect(await screen.findByRole('status')).toBeTruthy();
    expect(screen.queryByText('ホーム')).toBeNull();
    expect(screen.queryByText('ログイン画面')).toBeNull();
  });

  it('サーバーに接続できないときは、エラーと再試行を出し(ログイン画面へは移さない)、再試行で回復する', async () => {
    let up = false;
    mockApi({
      'GET /api/me': () => (up ? json(200, ME) : apiError(500, 'internal_error')),
    });
    renderAt('/');
    expect((await screen.findByRole('alert')).textContent).toContain('サーバーに接続できません');
    expect(screen.queryByText('ログイン画面')).toBeNull();
    up = true;
    fireEvent.click(screen.getByRole('button', { name: '再試行' }));
    expect(await screen.findByText('ホーム')).toBeTruthy();
  });
});

describe('PublicOnly(ログイン前の画面)', () => {
  it('未ログインなら、ログイン・登録の画面を表示する', async () => {
    mockApi({ 'GET /api/me': () => apiError(401, 'unauthorized') });
    renderAt('/register');
    expect(await screen.findByText('登録画面')).toBeTruthy();
  });

  it('ログイン済みなら、ホームへ移る', async () => {
    mockApi({ 'GET /api/me': () => json(200, ME) });
    renderAt('/login');
    expect(await screen.findByText('ホーム')).toBeTruthy();
    expect(screen.getByTestId('where').textContent).toBe('/');
  });

  it('?next= があれば、そこへ戻る(招待リンクなど)。外部の URL・不正な値には、移らない', async () => {
    mockApi({ 'GET /api/me': () => json(200, ME) });
    renderAt('/login?next=%2Fw%2Fabc');
    expect(await screen.findByText('ワークスペース')).toBeTruthy();
    cleanup();
    renderAt('/login?next=https%3A%2F%2Fevil.example%2F');
    expect(await screen.findByText('ホーム')).toBeTruthy();
    expect(screen.getByTestId('where').textContent).toBe('/');
  });

  it('登録の直後(リカバリーコードの保存の確認が、まだ)は、ログイン済みでも、登録の画面にとどめる', async () => {
    mockApi({ 'GET /api/me': () => json(200, ME) });
    renderAt('/register');
    fireEvent.click(screen.getByRole('button', { name: '保留' }));
    expect(await screen.findByText('登録画面')).toBeTruthy();
    expect(screen.getByTestId('where').textContent).toBe('/register');
  });

  it('状態の取得に失敗したときは、エラーと再試行を出す', async () => {
    mockApi({ 'GET /api/me': () => apiError(500, 'internal_error') });
    renderAt('/login');
    expect((await screen.findByRole('alert')).textContent).toContain('サーバーに接続できません');
  });
});

describe('usePendingRecovery', () => {
  it('Provider の外で使うと、分かりやすいエラー', () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    expect(() => render(<SetPending />)).toThrow('PendingRecoveryProvider');
    spy.mockRestore();
  });
});
