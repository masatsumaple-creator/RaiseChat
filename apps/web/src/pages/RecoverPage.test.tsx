// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PendingRecoveryProvider } from '../auth/pending-recovery';
import { apiError, json, mockApi, type Handler } from '../test/mock-api';
import { LoginPage } from './LoginPage';
import { RecoverPage } from './RecoverPage';

const NEW_CODE = 'ABCD-EFGH-JKMN-PQRS-TVWX-0123-4567';

function Where() {
  const location = useLocation();
  return <p data-testid="where">{location.pathname}</p>;
}

function renderRecover(routes: Record<string, Handler> = {}, path = '/recover') {
  const api = mockApi({ 'GET /api/me': () => apiError(401, 'unauthorized'), ...routes });
  const client = new QueryClient();
  render(
    <QueryClientProvider client={client}>
      <PendingRecoveryProvider>
        <MemoryRouter initialEntries={[path]}>
          <Where />
          <Routes>
            <Route path="/recover" element={<RecoverPage />} />
            <Route path="/login" element={<LoginPage />} />
          </Routes>
        </MemoryRouter>
      </PendingRecoveryProvider>
    </QueryClientProvider>,
  );
  return { ...api, client };
}

const fill = (values: {
  username?: string;
  code?: string;
  password?: string;
  confirm?: string;
}) => {
  const set = (label: RegExp | string, value: string | undefined) => {
    if (value !== undefined) fireEvent.change(screen.getByLabelText(label), { target: { value } });
  };
  set('ユーザー名', values.username);
  set('リカバリーコード', values.code);
  set(/^新しいパスワード\(\d+ 文字以上\)$/, values.password);
  set('新しいパスワード(確認)', values.confirm);
};
const submit = () => fireEvent.click(screen.getByRole('button', { name: '再設定' }));
const valid = {
  username: 'taro',
  code: 'aaaa bbbb',
  password: 'new-password-1',
  confirm: 'new-password-1',
};

beforeEach(() => window.localStorage.clear());
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('ログイン画面からのリンク', () => {
  it('ログイン画面に、「パスワードを忘れた場合」のリンクがあり、再設定の画面へ移れる', async () => {
    renderRecover({}, '/login');
    const link = await screen.findByRole('link', { name: 'パスワードを忘れた場合' });
    expect(link.getAttribute('href')).toBe('/recover');
    fireEvent.click(link);
    expect(await screen.findByRole('heading', { name: 'パスワードの再設定' })).toBeTruthy();
  });
});

describe('RecoverPage(パスワードの再設定。FR-005)', () => {
  it('入力した値を、そのまま、サーバーへ送る(コードの正規化は、サーバーが行う)', async () => {
    const api = renderRecover({
      'POST /api/auth/recover': ({ body }) => {
        expect(body).toEqual({
          username: 'taro',
          recoveryCode: 'aaaa bbbb',
          newPassword: 'new-password-1',
        });
        return json(200, { recoveryCode: NEW_CODE });
      },
    });
    fill(valid);
    submit();
    await screen.findByTestId('recovery-code');
    expect(api.calls).toContain('POST /api/auth/recover');
  });

  it('パスワードが短い・長い・確認用と一致しないときは、送らずに、理由を示す', () => {
    const api = renderRecover();
    fill({ ...valid, password: 'short', confirm: 'short' });
    submit();
    expect(screen.getByRole('alert').textContent).toContain('8 文字以上');
    fill({ ...valid, password: 'x'.repeat(129), confirm: 'x'.repeat(129) });
    submit();
    expect(screen.getByRole('alert').textContent).toContain('128 文字以下');
    fill({ ...valid, confirm: 'different-password' });
    submit();
    expect(screen.getByRole('alert').textContent).toContain('一致しません');
    expect(api.calls.filter((c) => c.includes('/recover'))).toEqual([]);
  });

  it('失敗は、サーバーの文言のまま示す(コードの誤りと、ユーザー名の不存在を、区別しない)。入力は、残る', async () => {
    renderRecover({
      'POST /api/auth/recover': () =>
        apiError(401, 'invalid_recovery', 'ユーザー名またはリカバリーコードが正しくありません。'),
    });
    fill(valid);
    submit();
    expect((await screen.findByRole('alert')).textContent).toBe(
      'ユーザー名またはリカバリーコードが正しくありません。',
    );
    expect((screen.getByLabelText('ユーザー名') as HTMLInputElement).value).toBe('taro');
    expect(screen.queryByTestId('recovery-code')).toBeNull();
  });

  it('429 は、しばらく待つ案内を出す', async () => {
    renderRecover({
      'POST /api/auth/recover': () => apiError(429, 'rate_limited', 'サーバーの文言'),
    });
    fill(valid);
    submit();
    expect((await screen.findByRole('alert')).textContent).toBe(
      '試行が多すぎます。15 分ほど待ってから、もう一度お試しください。',
    );
  });

  it('送信中は、ボタンを押せない(二重に送らない)', async () => {
    let finish!: () => void;
    const api = renderRecover({
      'POST /api/auth/recover': () =>
        new Promise<Response>((resolve) => {
          finish = () => resolve(json(200, { recoveryCode: NEW_CODE }));
        }),
    });
    fill(valid);
    submit();
    await waitFor(() =>
      expect((screen.getByRole('button', { name: '再設定' }) as HTMLButtonElement).disabled).toBe(
        true,
      ),
    );
    submit();
    expect(api.calls.filter((c) => c.includes('/recover'))).toHaveLength(1);
    finish();
    await screen.findByTestId('recovery-code');
  });
});

describe('成功したあと(新しいリカバリーコード)', () => {
  async function succeed() {
    const api = renderRecover({
      'POST /api/auth/recover': () => json(200, { recoveryCode: NEW_CODE }),
    });
    fill(valid);
    submit();
    await screen.findByTestId('recovery-code');
    return api;
  }

  it('新しいコードを、一度だけ表示する。保存の確認が済むまで、ログインへ進めない。確認すると、ログイン画面へ移る', async () => {
    await succeed();
    expect(screen.getByTestId('recovery-code').textContent).toBe(NEW_CODE);
    expect(
      screen.getByRole('heading', { name: '新しいリカバリーコードを保存してください' }),
    ).toBeTruthy();
    const proceed = screen.getByRole('button', { name: 'ログインへ' }) as HTMLButtonElement;
    expect(proceed.disabled).toBe(true);
    fireEvent.click(screen.getByLabelText('リカバリーコードを保存しました'));
    expect(proceed.disabled).toBe(false);
    fireEvent.click(proceed);
    await waitFor(() => expect(screen.getByTestId('where').textContent).toBe('/login'));
    expect(await screen.findByRole('heading', { name: 'ログイン' })).toBeTruthy();
    // ログイン画面には、コードが残っていない
    expect(screen.queryByText(NEW_CODE)).toBeNull();
  });

  it('コピーできる。失敗したら、手で書き写す案内を出す', async () => {
    await succeed();
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal('navigator', { clipboard: { writeText } });
    fireEvent.click(screen.getByRole('button', { name: 'コピー' }));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith(NEW_CODE));
    writeText.mockRejectedValueOnce(new Error('拒否'));
    fireEvent.click(screen.getByRole('button', { name: 'コピー' }));
    expect((await screen.findByRole('alert')).textContent).toContain('手で書き写してください');
  });

  it('コードは、ブラウザの保存領域(localStorage・sessionStorage)に、書かれない', async () => {
    const local = vi.spyOn(Storage.prototype, 'setItem');
    await succeed();
    for (const call of local.mock.calls) {
      expect(String(call[1])).not.toContain(NEW_CODE);
    }
    expect(JSON.stringify({ ...window.localStorage })).not.toContain(NEW_CODE);
    expect(JSON.stringify({ ...window.sessionStorage })).not.toContain(NEW_CODE);
    local.mockRestore();
  });

  it('画面を離れると、新しいコードは、メモリ上の記録(mutation の結果)からも、すぐに捨てられる', async () => {
    const { client } = await succeed();
    expect(client.getMutationCache().getAll()).toHaveLength(1);
    cleanup();
    await waitFor(() => expect(client.getMutationCache().getAll()).toHaveLength(0));
  });

  it('画面を離れて、戻ると、コードは消えている(入力の画面に戻る)', async () => {
    await succeed();
    cleanup();
    renderRecover();
    expect(await screen.findByRole('heading', { name: 'パスワードの再設定' })).toBeTruthy();
    expect(screen.queryByText(NEW_CODE)).toBeNull();
    expect(screen.queryByTestId('recovery-code')).toBeNull();
  });
});
