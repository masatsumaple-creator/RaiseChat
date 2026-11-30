import type { ChannelResponse, WorkspaceResponse } from '@raisechat/shared';
import { Link } from 'react-router-dom';
import { UnreadBadges } from '../chat/UnreadBadges';
import { channelLabel } from './channel-label';

/** チャンネル・DM へのリンク。未読があれば、太字にして、未読数とメンション数のバッジを付ける(FR-401、402) */
function ChannelLink({
  base,
  channel,
  current,
}: {
  base: string;
  channel: ChannelResponse;
  current: boolean;
}) {
  const hasUnread = channel.unreadCount > 0 || channel.mentionCount > 0;
  return (
    <Link
      to={`${base}/c/${channel.id}`}
      aria-current={current ? 'page' : undefined}
      className={hasUnread ? 'unread' : undefined}
    >
      {channelLabel(channel)}
      <UnreadBadges unread={channel.unreadCount} mention={channel.mentionCount} />
    </Link>
  );
}

/** サイドバーのチャンネル一覧と、ワークスペースの操作(チャンネルの作成・検索、メンバー、招待) */
export function ChannelNav({
  workspace,
  channels,
  currentChannelId,
  threadUnreadCount = 0,
}: {
  workspace: WorkspaceResponse;
  channels: ChannelResponse[];
  currentChannelId: string | undefined;
  /** 未読のスレッドの返信の数(「スレッド」の項目のバッジ。FR-401) */
  threadUnreadCount?: number;
}) {
  const base = `/w/${workspace.id}`;
  const dms = channels.filter((c) => c.type === 'dm');
  return (
    <>
      <nav aria-label="チャンネル">
        <ul>
          {channels
            .filter((c) => c.type !== 'dm')
            .map((c) => (
              <li key={c.id}>
                <ChannelLink base={base} channel={c} current={c.id === currentChannelId} />
              </li>
            ))}
        </ul>
        <ul>
          <li>
            <Link to={`${base}/channels/new`}>チャンネルを作成</Link>
          </li>
          <li>
            <Link to={`${base}/channels/browse`}>チャンネルを探す</Link>
          </li>
          <li>
            <Link to={`${base}/members`}>メンバー</Link>
          </li>
          {workspace.role === 'owner' && (
            <li>
              <Link to={`${base}/invitations`}>招待リンクの管理</Link>
            </li>
          )}
        </ul>
      </nav>
      <nav aria-label="スレッドの項目">
        <ul>
          <li>
            <Link to={`${base}/threads`} className={threadUnreadCount > 0 ? 'unread' : undefined}>
              スレッド
              <UnreadBadges unread={threadUnreadCount} mention={0} />
            </Link>
          </li>
        </ul>
      </nav>
      <nav aria-label="ダイレクトメッセージ">
        <ul>
          {dms.map((c) => (
            <li key={c.id}>
              <ChannelLink base={base} channel={c} current={c.id === currentChannelId} />
            </li>
          ))}
          <li>
            <Link to={`${base}/dms/new`}>DM を始める</Link>
          </li>
        </ul>
      </nav>
    </>
  );
}
