// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { NotificationButton } from './NotificationButton';

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

/** window.Notification の代わり。許可を求めると、next の結果になる */
function stubNotification(initial: NotificationPermission, next: NotificationPermission) {
  const state = { permission: initial };
  const requestPermission = vi.fn(async () => {
    state.permission = next;
    return next;
  });
  class FakeNotification {
    static get permission() {
      return state.permission;
    }
    static requestPermission = requestPermission;
  }
  vi.stubGlobal('Notification', FakeNotification);
  return { requestPermission };
}

describe('NotificationButton(通知の許可を求める操作。FR-402)', () => {
  it('まだ決めていないときは、ボタンを出す。押すと、許可を求める(押すまでは、求めない)', async () => {
    const { requestPermission } = stubNotification('default', 'granted');
    render(<NotificationButton />);
    expect(requestPermission).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'メンションの通知を許可' }));
    expect(requestPermission).toHaveBeenCalledTimes(1);
    // 許可されたら、ボタンは、消える
    await waitFor(() => expect(screen.queryByRole('button')).toBeNull());
    expect(screen.queryByText(/拒否されています/)).toBeNull();
  });

  it('許可を求めて、拒否されたら、ブラウザの設定で変えられる、という案内だけを出す(ボタンは、消える)', async () => {
    stubNotification('default', 'denied');
    render(<NotificationButton />);
    fireEvent.click(screen.getByRole('button', { name: 'メンションの通知を許可' }));
    expect(await screen.findByText(/ブラウザの通知は、拒否されています/)).toBeTruthy();
    expect(screen.queryByRole('button')).toBeNull();
  });

  it('すでに拒否されているときは、案内だけ。すでに許可されているときは、何も出さない', () => {
    stubNotification('denied', 'denied');
    const { container } = render(<NotificationButton />);
    expect(screen.getByText(/拒否されています/)).toBeTruthy();
    expect(screen.queryByRole('button')).toBeNull();
    cleanup();
    stubNotification('granted', 'granted');
    const granted = render(<NotificationButton />);
    expect(granted.container.innerHTML).toBe('');
    void container;
  });

  it('Notification に対応していないブラウザでは、何も出さない(落ちない)', () => {
    vi.stubGlobal('Notification', undefined);
    delete (window as unknown as { Notification?: unknown }).Notification;
    const { container } = render(<NotificationButton />);
    expect(container.innerHTML).toBe('');
  });

  it('許可を求める処理が失敗しても、落ちない(状態を読み直す)', async () => {
    const state = { permission: 'default' as NotificationPermission };
    class Failing {
      static get permission() {
        return state.permission;
      }
      static requestPermission = vi.fn(async () => {
        throw new Error('失敗');
      });
    }
    vi.stubGlobal('Notification', Failing);
    render(<NotificationButton />);
    fireEvent.click(screen.getByRole('button', { name: 'メンションの通知を許可' }));
    await waitFor(() => expect(Failing.requestPermission).toHaveBeenCalled());
    // まだ決まっていないので、ボタンは、残る(もう一度、試せる)
    expect(screen.getByRole('button', { name: 'メンションの通知を許可' })).toBeTruthy();
  });
});
