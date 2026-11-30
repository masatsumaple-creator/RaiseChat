import { sql } from 'drizzle-orm';
import type { Db } from '../db/client';

export interface ChannelCounts {
  /** 未読のトップレベルのメッセージの数(自分の投稿・削除済み・スレッドの返信を除く。FR-401) */
  unreadCount: number;
  /** 未読の、自分宛のメンションの数(そのチャンネルの、トップレベルとスレッドの返信の両方。FR-402) */
  mentionCount: number;
  /** 自分がミュートしているか(FR-403)。unreadCount は、ミュート中でも、実際の数 */
  muted: boolean;
}

interface CountRow {
  channel_id: string;
  unread: number;
  mentions: number;
  muted: boolean;
}

/**
 * 自分が参加しているチャンネル・DM ごとの、未読数とメンション数(設計書 §3.2)。取得のたびに、DB から数える(キャッシュしない)。
 * ワークスペースを指定すると、そのワークスペースの分。チャンネルを指定すると、そのチャンネルだけ。
 * 2 つの集計を、1 回の問い合わせで行う(チャンネルの数・メッセージの数に、問い合わせの回数が比例しない)。
 * 数が 0 のチャンネルも、結果に含める。
 */
export async function loadChannelCounts(
  db: Pick<Db, 'execute'>,
  me: string,
  scope: { workspaceId: string } | { channelId: string },
): Promise<Map<string, ChannelCounts>> {
  const filter =
    'workspaceId' in scope
      ? sql`c.workspace_id = ${scope.workspaceId}::uuid`
      : sql`c.id = ${scope.channelId}::uuid`;
  const rows = (await db.execute(sql`
    SELECT cm.channel_id AS channel_id,
           cm.muted AS muted,
           (SELECT count(*)::int
              FROM messages m
             WHERE m.channel_id = cm.channel_id
               AND m.parent_id IS NULL
               AND m.deleted_at IS NULL
               AND m.user_id <> ${me}::uuid
               AND m.id > cm.last_read_message_id) AS unread,
           (SELECT count(*)::int
              FROM mentions mn
              JOIN messages m ON m.id = mn.message_id
             WHERE m.channel_id = cm.channel_id
               AND m.deleted_at IS NULL
               AND mn.user_id = ${me}::uuid
               AND mn.read_at IS NULL) AS mentions
      FROM channel_members cm
      JOIN channels c ON c.id = cm.channel_id
     WHERE cm.user_id = ${me}::uuid AND ${filter}
  `)) as unknown as CountRow[];
  return new Map(
    rows.map((r) => [
      r.channel_id,
      { unreadCount: r.unread, mentionCount: r.mentions, muted: r.muted },
    ]),
  );
}
