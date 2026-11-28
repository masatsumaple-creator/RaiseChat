import { sql } from 'drizzle-orm';
import type { Db } from '../db/client';

/**
 * チャンネル・DM の参加者(ChannelMember)を作る、唯一の処理(設計書 §12 のフェーズ 5 で決めること(7))。
 * 既読位置の初期値は、そのチャンネルの、その時点の、最新のトップレベルのメッセージの ID にする
 * (参加前の履歴を、未読にしない。履歴がなければ 0)。DB の既定値(0)には、頼らない。
 * すでに参加していれば、何もしない(既読位置も、変えない)。新しく作ったときだけ true。
 * ChannelMember を作る場所は、すべて、この関数を使う(直接、挿入しない)。
 */
export async function addChannelMember(
  tx: Pick<Db, 'execute'>,
  channelId: string,
  userId: string,
): Promise<boolean> {
  const rows = await tx.execute(sql`
    INSERT INTO channel_members (channel_id, user_id, last_read_message_id)
    SELECT ${channelId}::uuid, ${userId}::uuid, COALESCE(MAX(m.id), 0)
      FROM messages m
     WHERE m.channel_id = ${channelId}::uuid AND m.parent_id IS NULL
    ON CONFLICT (channel_id, user_id) DO NOTHING
    RETURNING user_id
  `);
  return rows.length > 0;
}
