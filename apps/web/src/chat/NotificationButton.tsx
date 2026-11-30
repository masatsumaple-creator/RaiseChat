import { useState } from 'react';
import { browserNotification, permissionState } from './notification';

/**
 * ブラウザの通知を、許可してもらうための操作(FR-402)。許可は、ユーザーの操作(このボタン)で求める。
 * - まだ決めていない('default'): ボタンを出す
 * - 拒否された: ブラウザの設定で変えられる、という案内だけを出す(こちらからは、再度、求められない)
 * - 許可済み・未対応のブラウザ: 何も出さない
 */
export function NotificationButton() {
  const [permission, setPermission] = useState(permissionState());

  if (permission === 'default') {
    return (
      <button
        type="button"
        onClick={() => {
          const api = browserNotification();
          // 拒否・失敗しても、何も起きない(状態を、読み直すだけ)
          void api?.requestPermission().then(
            () => setPermission(permissionState(api)),
            () => setPermission(permissionState(api)),
          );
        }}
      >
        メンションの通知を許可
      </button>
    );
  }
  if (permission === 'denied') {
    return (
      <span className="notification-denied">
        ブラウザの通知は、拒否されています(ブラウザの設定で、変えられます)
      </span>
    );
  }
  return null;
}
