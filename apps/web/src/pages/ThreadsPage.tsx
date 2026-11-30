import type { ThreadSummary } from '@raisechat/shared';
import { useQuery } from '@tanstack/react-query';
import { Link } from 'react-router-dom';
import { listThreads, threadsKey } from '../api/channels';
import { errorMessage } from '../api/client';
import { UnreadBadges } from '../chat/UnreadBadges';
import { useCurrentWorkspace } from './WorkspaceShell';

/** スレッドのチャンネルの表示(DM は、相手の名前。プライベートは、鍵つき) */
function channelText(t: ThreadSummary): string {
  if (t.channelType === 'dm') return `@ ${t.peerName ?? ''}`;
  return `${t.channelType === 'private' ? '🔒' : '#'} ${t.channelName ?? ''}`;
}

/** 親の本文の、一行の抜粋(長いものは、省略する) */
function excerpt(body: string | null): string {
  if (body === null) return 'このメッセージは、削除されました。';
  const line = body.replace(/\s+/g, ' ').trim();
  return line.length > 80 ? `${line.slice(0, 80)}…` : line;
}

/**
 * 自分が参加しているスレッドの一覧(FR-401。サイドバーの「スレッド」の項目から開く)。
 * 未読の返信があるものは、太字で、未読数のバッジを付ける。選ぶと、そのチャンネルで、スレッドのパネルが開く。
 */
export function ThreadsPage() {
  const workspace = useCurrentWorkspace();
  const threads = useQuery({
    queryKey: threadsKey(workspace.id),
    queryFn: ({ signal }) => listThreads(workspace.id, signal),
    retry: false,
  });

  return (
    <main>
      <h2>スレッド</h2>
      {threads.isPending && <p role="status">読み込み中…</p>}
      {threads.isError && <p role="alert">{errorMessage(threads.error)}</p>}
      {threads.data && threads.data.length === 0 && (
        <p>参加しているスレッドは、まだ、ありません。</p>
      )}
      {threads.data && threads.data.length > 0 && (
        <ul aria-label="参加しているスレッド">
          {threads.data.map((t) => (
            <li key={t.rootId}>
              <Link
                to={`/w/${workspace.id}/c/${t.channelId}?thread=${t.rootId}`}
                className={t.unreadCount > 0 ? 'unread' : undefined}
              >
                <span className="thread-channel">{channelText(t)}</span>{' '}
                <span className="thread-root">
                  {t.rootAuthor ? `${t.rootAuthor.displayName}: ` : ''}
                  {excerpt(t.rootBody)}
                </span>{' '}
                <span className="thread-count">返信 {t.replyCount} 件</span>
                <UnreadBadges unread={t.unreadCount} mention={0} />
              </Link>
            </li>
          ))}
        </ul>
      )}
    </main>
  );
}
