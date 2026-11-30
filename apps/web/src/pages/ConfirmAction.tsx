import { useState } from 'react';
import { errorMessage } from '../api/client';

/**
 * 確認つきの操作(キック・キックの解除・チャンネルの削除。FR-302、303、304)。
 * ボタンを押すと、確認のダイアログ(メッセージと、実行・キャンセル)が出る。キャンセルすると、何も起きない。
 * 実行に失敗したら、エラーを示して、確認を残す(もう一度、試せる)。成功したら、閉じる。
 */
export function ConfirmAction({
  label,
  message,
  confirmLabel,
  onConfirm,
}: {
  /** 最初のボタンの文字 */
  label: string;
  /** 確認のメッセージ(対象を、はっきり示す) */
  message: string;
  /** 実行のボタンの文字 */
  confirmLabel: string;
  onConfirm: () => Promise<unknown>;
}) {
  const [open, setOpen] = useState(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function run() {
    setPending(true);
    setError(null);
    try {
      await onConfirm();
      setOpen(false);
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setPending(false);
    }
  }

  if (!open) {
    return (
      <button type="button" onClick={() => setOpen(true)}>
        {label}
      </button>
    );
  }
  return (
    <span role="alertdialog" aria-label={message} className="confirm-action">
      <span>{message}</span>
      <button type="button" disabled={pending} onClick={() => void run()}>
        {confirmLabel}
      </button>
      <button
        type="button"
        disabled={pending}
        onClick={() => {
          setOpen(false);
          setError(null);
        }}
      >
        キャンセル
      </button>
      {error && <span role="alert">{error}</span>}
    </span>
  );
}
