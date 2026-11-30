// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from '../api/client';
import { ConfirmAction } from './ConfirmAction';

afterEach(cleanup);

function setup(onConfirm = vi.fn().mockResolvedValue(undefined)) {
  render(
    <ConfirmAction
      label="削除"
      message="本当に削除しますか?"
      confirmLabel="削除する"
      onConfirm={onConfirm}
    />,
  );
  return { onConfirm };
}

describe('ConfirmAction(確認つきの操作)', () => {
  it('最初は、操作のボタンだけ。押しても、まだ、実行しない(確認のメッセージが出る)', () => {
    const { onConfirm } = setup();
    expect(screen.queryByRole('alertdialog')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '削除' }));
    expect(screen.getByRole('alertdialog', { name: '本当に削除しますか?' })).toBeTruthy();
    expect(onConfirm).not.toHaveBeenCalled();
  });

  it('キャンセルすると、何も起きない(実行されず、元の状態に戻る)', () => {
    const { onConfirm } = setup();
    fireEvent.click(screen.getByRole('button', { name: '削除' }));
    fireEvent.click(screen.getByRole('button', { name: 'キャンセル' }));
    expect(onConfirm).not.toHaveBeenCalled();
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(screen.getByRole('button', { name: '削除' })).toBeTruthy();
  });

  it('実行すると、onConfirm を 1 回呼び、成功したら、閉じる', async () => {
    const { onConfirm } = setup();
    fireEvent.click(screen.getByRole('button', { name: '削除' }));
    fireEvent.click(screen.getByRole('button', { name: '削除する' }));
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    expect(onConfirm).toHaveBeenCalledTimes(1);
  });

  it('実行中は、ボタンを押せない(二重に実行しない)', async () => {
    let finish!: () => void;
    const onConfirm = vi.fn(() => new Promise<void>((resolve) => (finish = resolve)));
    setup(onConfirm);
    fireEvent.click(screen.getByRole('button', { name: '削除' }));
    fireEvent.click(screen.getByRole('button', { name: '削除する' }));
    expect((screen.getByRole('button', { name: '削除する' }) as HTMLButtonElement).disabled).toBe(
      true,
    );
    expect((screen.getByRole('button', { name: 'キャンセル' }) as HTMLButtonElement).disabled).toBe(
      true,
    );
    fireEvent.click(screen.getByRole('button', { name: '削除する' }));
    expect(onConfirm).toHaveBeenCalledTimes(1);
    finish();
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
  });

  it('失敗したら、エラーを示して、確認を残す(もう一度、試せる)。キャンセルで、エラーも消える', async () => {
    const onConfirm = vi.fn().mockRejectedValue(new ApiError(403, 'forbidden', 'オーナーだけです'));
    setup(onConfirm);
    fireEvent.click(screen.getByRole('button', { name: '削除' }));
    fireEvent.click(screen.getByRole('button', { name: '削除する' }));
    expect((await screen.findByRole('alert')).textContent).toBe('オーナーだけです');
    expect(screen.getByRole('alertdialog')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '削除する' }));
    await waitFor(() => expect(onConfirm).toHaveBeenCalledTimes(2));
    fireEvent.click(screen.getByRole('button', { name: 'キャンセル' }));
    fireEvent.click(screen.getByRole('button', { name: '削除' }));
    expect(screen.queryByRole('alert')).toBeNull();
  });
});
