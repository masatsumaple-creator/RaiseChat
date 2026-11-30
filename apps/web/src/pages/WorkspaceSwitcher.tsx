import type { WorkspaceResponse } from '@raisechat/shared';
import { Link } from 'react-router-dom';
import { badgeText } from '../chat/unread-cache';

/** 切り替えに出す、ワークスペースの情報。横断のバッジの分(mentionCount・hasUnread)は、あれば出す */
type SwitcherWorkspace = WorkspaceResponse & { mentionCount?: number; hasUnread?: boolean };

/**
 * 表示中でないワークスペースの、未読のメンション数(強調)と、未読の有無(ドット)(FR-207)。
 * メンションがあれば、数のバッジを出す。メンションがなくて、未読だけなら、ドットを出す。何もなければ、出さない。
 */
export function WorkspaceBadge({ mentionCount = 0, hasUnread = false }: SwitcherWorkspace) {
  if (mentionCount > 0) {
    return (
      <span role="img" aria-label={`メンション ${mentionCount} 件`} className="badge badge-mention">
        @{badgeText(mentionCount)}
      </span>
    );
  }
  if (hasUnread) {
    return <span role="img" aria-label="未読あり" className="unread-dot" />;
  }
  return null;
}

/**
 * ワークスペースの一覧と切り替え(FR-206)。切り替えると、そのワークスペースで参加しているチャンネルだけが見える。
 * 表示中でないワークスペースには、メンション数と、未読の有無(ドット)のバッジを出す(FR-207)。表示中のものには、出さない。
 */
export function WorkspaceSwitcher({
  workspaces,
  currentId,
}: {
  workspaces: SwitcherWorkspace[];
  currentId: string | undefined;
}) {
  return (
    <nav aria-label="ワークスペース">
      <ul>
        {workspaces.map((w) => (
          <li key={w.id}>
            <Link
              to={`/w/${w.id}`}
              aria-current={w.id === currentId ? 'page' : undefined}
              className={
                w.id !== currentId && (w.mentionCount || w.hasUnread) ? 'unread' : undefined
              }
            >
              {w.name}
              {w.id !== currentId && <WorkspaceBadge {...w} />}
            </Link>
          </li>
        ))}
      </ul>
      <Link to="/workspaces/new">ワークスペースを作成</Link>
    </nav>
  );
}
