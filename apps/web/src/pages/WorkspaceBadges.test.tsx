// @vitest-environment jsdom
import type { WorkspaceResponse, WorkspaceSummaryResponse } from '@raisechat/shared';
import { cleanup, render, screen, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, describe, expect, it } from 'vitest';
import { WorkspaceSwitcher } from './WorkspaceSwitcher';

afterEach(cleanup);

const ws = (
  id: string,
  name: string,
  mentionCount = 0,
  hasUnread = false,
): WorkspaceSummaryResponse => ({ id, name, role: 'member', mentionCount, hasUnread });

function renderSwitcher(
  workspaces: Array<WorkspaceSummaryResponse | WorkspaceResponse>,
  currentId = 'a',
) {
  render(
    <MemoryRouter>
      <WorkspaceSwitcher workspaces={workspaces} currentId={currentId} />
    </MemoryRouter>,
  );
  return within(screen.getByRole('navigation', { name: 'ワークスペース' }));
}

describe('横断のバッジ(ワークスペースの切り替え。FR-207)', () => {
  it('表示中でないワークスペースに、メンション数のバッジを出す。表示中のものには、出さない', () => {
    const nav = renderSwitcher([ws('a', 'いま', 5, true), ws('b', '別', 2, true)]);
    const current = nav.getByRole('link', { name: /いま/ });
    expect(within(current).queryByRole('img')).toBeNull();
    expect(current.textContent).toBe('いま');
    const other = nav.getByRole('link', { name: /別/ });
    const badge = within(other).getByRole('img', { name: 'メンション 2 件' });
    expect(badge.textContent).toBe('@2');
    expect(badge.className).toContain('badge-mention');
    expect(other.className).toBe('unread');
  });

  it('99 を超えたら 99+', () => {
    const nav = renderSwitcher([ws('a', 'いま'), ws('b', '別', 150)]);
    expect(nav.getByRole('img', { name: 'メンション 150 件' }).textContent).toBe('@99+');
  });

  it('メンションがなくて、未読だけなら、ドット(未読あり)。メンションがあれば、ドットは重ねない', () => {
    const nav = renderSwitcher([
      ws('a', 'いま'),
      ws('b', '未読だけ', 0, true),
      ws('c', '両方', 3, true),
    ]);
    const dot = within(nav.getByRole('link', { name: /未読だけ/ })).getByRole('img', {
      name: '未読あり',
    });
    expect(dot.className).toBe('unread-dot');
    expect(dot.textContent).toBe('');
    const both = nav.getByRole('link', { name: /両方/ });
    expect(within(both).getAllByRole('img')).toHaveLength(1);
    expect(within(both).getByRole('img', { name: 'メンション 3 件' })).toBeTruthy();
  });

  it('何もなければ、バッジも、太字もない。バッジ用の項目がない(古い形の)データでも、落ちない', () => {
    const nav = renderSwitcher([
      ws('a', 'いま'),
      ws('b', '静か'),
      { id: 'c', name: '古い形', role: 'member' },
    ]);
    for (const name of [/静か/, /古い形/]) {
      const link = nav.getByRole('link', { name });
      expect(within(link).queryByRole('img')).toBeNull();
      expect(link.className).toBe('');
    }
  });

  it('メンション数が 0 でも、未読があれば、太字になる(ドットつき)', () => {
    const nav = renderSwitcher([ws('a', 'いま'), ws('b', '別', 0, true)]);
    expect(nav.getByRole('link', { name: /別/ }).className).toBe('unread');
  });
});
