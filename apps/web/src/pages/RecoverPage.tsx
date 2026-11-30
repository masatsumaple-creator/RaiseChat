import { PASSWORD_MAX_LENGTH, PASSWORD_MIN_LENGTH, codePointLength } from '@raisechat/shared';
import { useMutation } from '@tanstack/react-query';
import { useState, type FormEvent } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { recover } from '../api/auth';
import { ApiError, errorMessage } from '../api/client';

/**
 * 429 は、サーバーの文言より具体的に、しばらく待つよう案内する
 * (FR-005。試行は、接続元とユーザー名の組で 15 分に 5 回、接続元の全体で 15 分に 30 回まで)
 */
function recoverErrorMessage(error: unknown): string {
  if (error instanceof ApiError && error.status === 429) {
    return '試行が多すぎます。15 分ほど待ってから、もう一度お試しください。';
  }
  return errorMessage(error);
}

/** 再設定に成功したあとに、新しいリカバリーコードを一度だけ見せる。保存の確認が済むまで、先へ進めない */
function NewRecoveryCodeStep({ code }: { code: string }) {
  const navigate = useNavigate();
  const [saved, setSaved] = useState(false);
  const [copyFailed, setCopyFailed] = useState(false);

  async function copy() {
    try {
      await navigator.clipboard.writeText(code);
      setCopyFailed(false);
    } catch {
      setCopyFailed(true);
    }
  }

  return (
    <main>
      <h1>新しいリカバリーコードを保存してください</h1>
      <p>
        パスワードを再設定しました。以前のリカバリーコードは、使えなくなりました。
        <strong>新しいコードが表示されるのは、今回だけです。</strong>
        安全な場所に保存してください。
      </p>
      <p>
        <code data-testid="recovery-code">{code}</code>
      </p>
      <button type="button" onClick={() => void copy()}>
        コピー
      </button>
      {copyFailed && <p role="alert">コピーできませんでした。手で書き写してください。</p>}
      <label>
        <input type="checkbox" checked={saved} onChange={(e) => setSaved(e.target.checked)} />
        リカバリーコードを保存しました
      </label>
      <button
        type="button"
        disabled={!saved}
        // 再設定で、全セッションが失効しているため、ログイン画面へ移す
        onClick={() => void navigate('/login', { replace: true })}
      >
        ログインへ
      </button>
    </main>
  );
}

/**
 * パスワードの再設定(FR-005)。ユーザー名とリカバリーコードと新しいパスワードで、ユーザー自身が行う。
 * - 入力の形式(パスワードの長さ・確認用の再入力の一致)は、送る前に確かめる(補助。サーバーの検証が正)
 * - 失敗は、サーバーの文言のまま示す(コードの誤りと、ユーザー名の不存在を、区別しない)。429 は、待つ案内
 * - 成功したら、新しいリカバリーコードを、一度だけ表示する。コードは、この画面の状態にだけ置き、
 *   ブラウザの保存領域には、書かない(画面を離れる・再読み込みで、消える)
 */
export function RecoverPage() {
  const [username, setUsername] = useState('');
  const [recoveryCode, setRecoveryCode] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [confirm, setConfirm] = useState('');
  const [formError, setFormError] = useState<string | null>(null);

  // gcTime: 0 で、この画面を離れたら、結果(新しいリカバリーコード)を、メモリからも、すぐに捨てる
  const mutation = useMutation({ mutationFn: recover, gcTime: 0 });

  if (mutation.isSuccess) return <NewRecoveryCodeStep code={mutation.data.recoveryCode} />;

  function onSubmit(event: FormEvent) {
    event.preventDefault();
    const length = codePointLength(newPassword);
    if (length < PASSWORD_MIN_LENGTH || length > PASSWORD_MAX_LENGTH) {
      setFormError(
        `パスワードは ${PASSWORD_MIN_LENGTH} 文字以上 ${PASSWORD_MAX_LENGTH} 文字以下にしてください。`,
      );
      return;
    }
    if (newPassword !== confirm) {
      setFormError('新しいパスワードと、確認用の入力が、一致しません。');
      return;
    }
    setFormError(null);
    mutation.mutate({ username, recoveryCode, newPassword });
  }

  return (
    <main>
      <h1>パスワードの再設定</h1>
      <p>登録のときに保存した、リカバリーコードで、パスワードを再設定できます。</p>
      <form onSubmit={onSubmit}>
        <label>
          ユーザー名
          <input
            name="username"
            autoComplete="username"
            required
            value={username}
            onChange={(e) => setUsername(e.target.value)}
          />
        </label>
        <label>
          リカバリーコード
          <input
            name="recoveryCode"
            autoComplete="off"
            spellCheck={false}
            required
            value={recoveryCode}
            onChange={(e) => setRecoveryCode(e.target.value)}
          />
        </label>
        <label>
          新しいパスワード({PASSWORD_MIN_LENGTH} 文字以上)
          <input
            name="newPassword"
            type="password"
            autoComplete="new-password"
            required
            value={newPassword}
            onChange={(e) => setNewPassword(e.target.value)}
          />
        </label>
        <label>
          新しいパスワード(確認)
          <input
            name="confirmPassword"
            type="password"
            autoComplete="new-password"
            required
            value={confirm}
            onChange={(e) => setConfirm(e.target.value)}
          />
        </label>
        {formError && <p role="alert">{formError}</p>}
        {!formError && mutation.isError && (
          <p role="alert">{recoverErrorMessage(mutation.error)}</p>
        )}
        <button type="submit" disabled={mutation.isPending}>
          再設定
        </button>
      </form>
      <p>
        <Link to="/login">ログインへ戻る</Link>
      </p>
    </main>
  );
}
