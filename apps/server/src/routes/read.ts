import {
  markReadSchema,
  markThreadReadSchema,
  type MarkReadResponse,
  type MarkThreadReadResponse,
  type ReadUpdatedPayload,
  type ThreadSummary,
} from '@raisechat/shared';
import { and, eq, isNull, sql } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import { channelOf, requireChannel } from '../auth/channel-guards';
import { authOf } from '../auth/guards';
import { requireMessageChannel, targetMessageOf } from '../auth/message-guards';
import { requireMember, workspaceOf } from '../auth/workspace-guards';
import { loadChannelCounts } from '../channels/unread';
import type { Db } from '../db/client';
import { channelMembers, channels, mentions, messages, threadMembers } from '../db/schema';
import { avatarUrlFor } from '../profile/avatar';
import { loadPeers } from './channels';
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

  // スレッドの既読位置(FR-401)。親は、トップレベルのメッセージ。messageId は、そのスレッドの返信(削除済みを含む)の ID。
  // 自分が ThreadMember のスレッドは、既読位置を、戻さずに更新する。ThreadMember でなくても、そのスレッドの返信内の、
  // 自分宛のメンションは、すべて既読にする(スレッドに参加していなくても、開くまでは、未読として数えられる。FR-402)
  app.post<{ Params: { id: string } }>(
    '/api/messages/:id/thread/read',
    { preHandler: requireMessageChannel(db) },
    async (request): Promise<MarkThreadReadResponse> => {
      const { messageId } = parseWith(markThreadReadSchema, request.body);
      const root = targetMessageOf(request);
      const me = authOf(request).user.id;
      if (root.parentId !== null) {
        throw new AppError(400, 'bad_request', '返信には、スレッドの既読を付けられません。');
      }
      const [reply] = await db
        .select({ id: messages.id })
        .from(messages)
        .where(and(eq(messages.id, messageId), eq(messages.parentId, root.id)));
      if (!reply) {
        throw new AppError(400, 'invalid_message', '既読にするメッセージが、正しくありません。');
      }

      const result = await db.transaction(async (tx) => {
        const [member] = await tx
          .select({ position: threadMembers.lastReadMessageId })
          .from(threadMembers)
          .where(and(eq(threadMembers.rootMessageId, root.id), eq(threadMembers.userId, me)))
          .for('update');
        let position: number | null = null;
        let moved = false;
        if (member) {
          position = Math.max(member.position, messageId);
          if (position !== member.position) {
            moved = true;
            await tx
              .update(threadMembers)
              .set({ lastReadMessageId: position })
              .where(and(eq(threadMembers.rootMessageId, root.id), eq(threadMembers.userId, me)));
          }
        }
        const read = await tx
          .update(mentions)
          .set({ readAt: sql`now()` })
          .where(
            and(
              eq(mentions.userId, me),
              isNull(mentions.readAt),
              sql`${mentions.messageId} IN (SELECT id FROM messages WHERE parent_id = ${root.id})`,
            ),
          )
          .returning({ messageId: mentions.messageId });
        return { position, moved: moved || read.length > 0 };
      });

      // ThreadMember でなければ、そのスレッドの未読は、数えない(0)
      const [unread] =
        result.position === null
          ? [{ n: 0 }]
          : await db
              .select({ n: sql<number>`count(*)::int` })
              .from(messages)
              .where(
                and(
                  eq(messages.parentId, root.id),
                  isNull(messages.deletedAt),
                  sql`${messages.userId} <> ${me}`,
                  sql`${messages.id} > ${result.position}`,
                ),
              );
      const counts = (await loadChannelCounts(db, me, { channelId: root.channelId })).get(
        root.channelId,
      );
      const response: MarkThreadReadResponse = {
        lastReadMessageId: result.position,
        unreadCount: unread?.n ?? 0,
        mentionCount: counts?.mentionCount ?? 0,
      };
      if (result.moved) {
        const [ch] = await db
          .select({ workspaceId: channels.workspaceId })
          .from(channels)
          .where(eq(channels.id, root.channelId));
        const payload: ReadUpdatedPayload = {
          kind: 'thread',
          rootId: root.id,
          channelId: root.channelId,
          workspaceId: ch!.workspaceId,
          ...response,
        };
        realtime.emit(userRoom(me), 'read:updated', payload);
      }
      return response;
    },
  );

  // 自分が参加しているスレッドの一覧と、スレッドごとの、未読の返信の数(サイドバーの「スレッド」項目。FR-401)。
  // 最新の返信が新しい順(100 件まで)。まだ参加しているチャンネル・DM のものだけ。親が削除済みでも、返信が残っていれば、出る
  app.get<{ Params: { ws: string } }>(
    '/api/workspaces/:ws/threads',
    { preHandler: requireMember(db) },
    async (request): Promise<ThreadSummary[]> => {
      const me = authOf(request).user.id;
      const workspaceId = workspaceOf(request).workspaceId;
      const rows = (await db.execute(sql`
        SELECT tm.root_message_id AS root_id,
               m.channel_id AS channel_id,
               cm.muted AS channel_muted,
               c.type AS channel_type,
               c.name AS channel_name,
               m.body AS root_body,
               u.id AS author_id, u.username AS author_username,
               u.display_name AS author_display_name, u.avatar_key AS author_avatar_key,
               (m.deleted_at IS NOT NULL) AS root_deleted,
               (SELECT count(*)::int FROM messages r
                 WHERE r.parent_id = tm.root_message_id AND r.deleted_at IS NULL) AS reply_count,
               (SELECT count(*)::int FROM messages r
                 WHERE r.parent_id = tm.root_message_id AND r.deleted_at IS NULL
                   AND r.user_id <> ${me}::uuid AND r.id > tm.last_read_message_id) AS unread,
               (SELECT max(r.id) FROM messages r
                 WHERE r.parent_id = tm.root_message_id AND r.deleted_at IS NULL) AS last_reply_id
          FROM thread_members tm
          JOIN messages m ON m.id = tm.root_message_id
          JOIN channels c ON c.id = m.channel_id AND c.workspace_id = ${workspaceId}::uuid
          JOIN channel_members cm ON cm.channel_id = c.id AND cm.user_id = ${me}::uuid
          JOIN users u ON u.id = m.user_id
         WHERE tm.user_id = ${me}::uuid
         ORDER BY last_reply_id DESC NULLS LAST, tm.root_message_id DESC
         LIMIT 100
      `)) as unknown as Array<{
        root_id: number;
        channel_id: string;
        channel_type: 'public' | 'private' | 'dm';
        channel_name: string | null;
        channel_muted: boolean;
        root_body: string | null;
        author_id: string;
        author_username: string;
        author_display_name: string;
        author_avatar_key: string | null;
        root_deleted: boolean;
        reply_count: number;
        unread: number;
        last_reply_id: number | null;
      }>;
      const peers = await loadPeers(db, me, [
        ...new Set(rows.filter((r) => r.channel_type === 'dm').map((r) => r.channel_id)),
      ]);
      return rows.map((r) => ({
        rootId: Number(r.root_id),
        channelId: r.channel_id,
        channelType: r.channel_type,
        channelName: r.channel_name,
        channelMuted: r.channel_muted,
        peerName: peers.get(r.channel_id)?.displayName ?? null,
        rootBody: r.root_deleted ? null : r.root_body,
        rootAuthor: r.root_deleted
          ? null
          : {
              id: r.author_id,
              username: r.author_username,
              displayName: r.author_display_name,
              avatarUrl: avatarUrlFor(r.author_id, r.author_avatar_key),
            },
        replyCount: r.reply_count,
        unreadCount: r.unread,
        lastReplyId: r.last_reply_id === null ? null : Number(r.last_reply_id),
      }));
    },
  );
}
