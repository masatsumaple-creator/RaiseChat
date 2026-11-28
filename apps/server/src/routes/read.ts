import { markReadSchema, type MarkReadResponse, type ReadUpdatedPayload } from '@raisechat/shared';
import { and, eq, isNull, sql } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import { channelOf, requireChannel } from '../auth/channel-guards';
import { authOf } from '../auth/guards';
import { loadChannelCounts } from '../channels/unread';
import type { Db } from '../db/client';
import { channelMembers, mentions, messages } from '../db/schema';
import { AppError, parseWith } from '../errors';
import { userRoom, type Realtime } from '../realtime/realtime';

export interface ReadRouteDeps {
  db: Db;
  realtime: Realtime;
}

/**
 * 既読位置(FR-401。設計書 §5.5)。チャンネル・DM の参加者だけ(参加者でなければ、存在を隠して 404)。
 */
export function registerReadRoutes(app: FastifyInstance, deps: ReadRouteDeps): void {
  const { db, realtime } = deps;

  // 既読位置を、戻さずに更新する。小さい ID なら、何もしない。同じ呼び出しで、更新した位置までの、
  // そのチャンネルのトップレベルのメッセージの、自分宛のメンションを、既読にする(位置より後は、既読にしない)
  app.post<{ Params: { ch: string } }>(
    '/api/channels/:ch/read',
    { preHandler: requireChannel(db) },
    async (request): Promise<MarkReadResponse> => {
      const { messageId } = parseWith(markReadSchema, request.body);
      const channel = channelOf(request);
      const me = authOf(request).user.id;

      // このチャンネルの、トップレベルのメッセージ(削除済みを含む)の ID だけを受け付ける。
      // 丸めて受け付けると、存在しない ID を送るだけで、未読が、すべて消えてしまう
      const [target] = await db
        .select({ id: messages.id })
        .from(messages)
        .where(
          and(
            eq(messages.id, messageId),
            eq(messages.channelId, channel.id),
            isNull(messages.parentId),
          ),
        );
      if (!target) {
        throw new AppError(400, 'invalid_message', '既読にするメッセージが、正しくありません。');
      }

      const changed = await db.transaction(async (tx) => {
        const [before] = await tx
          .select({ position: channelMembers.lastReadMessageId })
          .from(channelMembers)
          .where(and(eq(channelMembers.channelId, channel.id), eq(channelMembers.userId, me)))
          .for('update');
        // 同時に、退出・キックされた
        if (!before) throw new AppError(404, 'not_found', '見つかりません。');
        const position = Math.max(before.position, messageId);
        if (position !== before.position) {
          await tx
            .update(channelMembers)
            .set({ lastReadMessageId: position })
            .where(and(eq(channelMembers.channelId, channel.id), eq(channelMembers.userId, me)));
        }
        const read = await tx
          .update(mentions)
          .set({ readAt: sql`now()` })
          .where(
            and(
              eq(mentions.userId, me),
              isNull(mentions.readAt),
              sql`${mentions.messageId} IN (
                SELECT id FROM messages
                 WHERE channel_id = ${channel.id} AND parent_id IS NULL AND id <= ${position}
              )`,
            ),
          )
          .returning({ messageId: mentions.messageId });
        return { position, moved: position !== before.position || read.length > 0 };
      });

      const counts = (await loadChannelCounts(db, me, { channelId: channel.id })).get(channel.id);
      const response: MarkReadResponse = {
        lastReadMessageId: changed.position,
        unreadCount: counts?.unreadCount ?? 0,
        mentionCount: counts?.mentionCount ?? 0,
      };
      // 変わったときだけ、自分の全ソケット(別のタブ・端末)へ知らせる
      if (changed.moved) {
        const payload: ReadUpdatedPayload = {
          kind: 'channel',
          channelId: channel.id,
          workspaceId: channel.workspaceId,
          ...response,
        };
        realtime.emit(userRoom(me), 'read:updated', payload);
      }
      return response;
    },
  );
}
