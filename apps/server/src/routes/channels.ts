import {
  addChannelMemberSchema,
  createChannelSchema,
  createDmSchema,
  setMutedSchema,
  type AdminChannelResponse,
  type ChannelMemberResponse,
  type ChannelResponse,
  type DmPeer,
  type SetMutedResponse,
} from '@raisechat/shared';
import { and, asc, desc, eq, ilike, inArray, ne, sql } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { channelOf, requireChannel } from '../auth/channel-guards';
import { authOf, requireUser } from '../auth/guards';
import { requireMember, requireOwner, workspaceOf } from '../auth/workspace-guards';
import type { Db } from '../db/client';
import { isUniqueViolation } from '../db/errors';
import { channelMembers, channels, memberships, users } from '../db/schema';
import { AppError, parseWith } from '../errors';
import { avatarUrlFor } from '../profile/avatar';
import { chRoom, userRoom, wsRoom, type Realtime } from '../realtime/realtime';
import { addChannelMember } from '../channels/members';
import { loadChannelCounts } from '../channels/unread';
import { channelLockKey } from './messages';

export interface ChannelRouteDeps {
  db: Db;
  realtime: Realtime;
  /** 添付の削除を、キューに積んだあとに、実体の削除を、すぐに試す。失敗しても、キューに残る */
  onStorageDeletionQueued?: () => void;
}

const notFound = () => new AppError(404, 'not_found', '見つかりません。');

/** そのワークスペースに、active で所属しているか。所属の行を、共有ロックする(同時のキックは、ロックの解放まで待つ) */
async function isActiveMember(
  tx: Pick<Db, 'select'>,
  workspaceId: string,
  userId: string,
): Promise<boolean> {
  const [row] = await tx
    .select({ status: memberships.status })
    .from(memberships)
    .where(and(eq(memberships.workspaceId, workspaceId), eq(memberships.userId, userId)))
    .for('share');
  return row?.status === 'active';
}
const channelIdSchema = z.uuid();

type ChannelRow = typeof channels.$inferSelect;

function toChannelResponse(row: ChannelRow, peer: DmPeer | null = null): ChannelResponse {
  return {
    id: row.id,
    workspaceId: row.workspaceId,
    type: row.type as ChannelResponse['type'],
    name: row.name,
    isDefault: row.isDefault,
    createdBy: row.createdBy,
    peer,
    unreadCount: 0,
    mentionCount: 0,
    muted: false,
  };
}

/** DM の相手(me から見た、もう 1 人)を、チャンネルごとに取る */
export async function loadPeers(db: Db, me: string, dmIds: string[]): Promise<Map<string, DmPeer>> {
  const result = new Map<string, DmPeer>();
  if (dmIds.length === 0) return result;
  const rows = await db
    .select({
      channelId: channelMembers.channelId,
      id: users.id,
      username: users.username,
      displayName: users.displayName,
      avatarKey: users.avatarKey,
    })
    .from(channelMembers)
    .innerJoin(users, eq(users.id, channelMembers.userId))
    .where(and(inArray(channelMembers.channelId, dmIds), ne(channelMembers.userId, me)));
  for (const r of rows) {
    result.set(r.channelId, {
      id: r.id,
      username: r.username,
      displayName: r.displayName,
      avatarUrl: avatarUrlFor(r.id, r.avatarKey),
    });
  }
  return result;
}

/** LIKE の特殊文字(% _ \)を、文字そのものとして扱うためにエスケープする */
function escapeLike(value: string): string {
  return value.replace(/[\\%_]/g, (c) => `\\${c}`);
}

/** 参加した人の情報(channel:member-joined のペイロード) */
async function loadChannelMember(db: Db, userId: string): Promise<ChannelMemberResponse> {
  const [u] = await db
    .select({
      id: users.id,
      username: users.username,
      displayName: users.displayName,
      statusText: users.statusText,
      avatarKey: users.avatarKey,
    })
    .from(users)
    .where(eq(users.id, userId));
  return {
    id: u!.id,
    username: u!.username,
    displayName: u!.displayName,
    statusText: u!.statusText,
    avatarUrl: avatarUrlFor(u!.id, u!.avatarKey),
  };
}

const listQuerySchema = z.object({
  // joinable=1: 未参加のパブリックチャンネルの一覧(FR-203)
  joinable: z.enum(['1', 'true']).optional(),
});

const membersQuerySchema = z.object({
  // メンション候補などの絞り込み。ユーザー名・表示名の前方一致(大文字小文字を区別しない)
  q: z.string().max(64).optional(),
});

export function registerChannelRoutes(app: FastifyInstance, deps: ChannelRouteDeps): void {
  const { db, realtime, onStorageDeletionQueued } = deps;

  /** チャンネルに加わった人の全ソケットを、ch ルームに参加させ(先に更新)、本人と参加者に知らせる(設計書 §6.3) */
  async function announceJoined(
    channelId: string,
    userId: string,
    channel: ChannelResponse,
  ): Promise<void> {
    realtime.joinUser(userId, [chRoom(channelId)]);
    realtime.emit(userRoom(userId), 'channel:added', channel);
    realtime.emit(chRoom(channelId), 'channel:member-joined', {
      channelId,
      user: await loadChannelMember(db, userId),
    });
  }

  // FR-202: 作成。作成者は参加者になる。名前は、同一ワークスペース内で一意(大文字小文字を区別しない)
  app.post<{ Params: { ws: string } }>(
    '/api/workspaces/:ws/channels',
    { preHandler: requireMember(db) },
    async (request, reply): Promise<ChannelResponse> => {
      const { name, type } = parseWith(createChannelSchema, request.body);
      const userId = authOf(request).user.id;
      const workspaceId = workspaceOf(request).workspaceId;
      try {
        const created = await db.transaction(async (tx) => {
          // 所属の行を共有ロックして、同時のキックとの順序を決める(キックされた人が、作成者として残らないように)
          if (!(await isActiveMember(tx, workspaceId, userId))) {
            throw new AppError(403, 'forbidden', 'このワークスペースは、利用できません。');
          }
          const [row] = await tx
            .insert(channels)
            .values({ workspaceId, type, name, createdBy: userId })
            .returning();
          await addChannelMember(tx, row!.id, userId);
          return row!;
        });
        const body = toChannelResponse(created);
        // 作成者の全ソケットを、ch ルームに参加させてから(先に更新)、通知する(設計書 §6.3)。
        // パブリックは ws ルームへ、プライベートは作成者の user ルームへ
        realtime.joinUser(userId, [chRoom(created.id)]);
        realtime.emit(
          type === 'public' ? wsRoom(workspaceId) : userRoom(userId),
          'channel:created',
          body,
        );
        return reply.status(201).send(body);
      } catch (error) {
        if (isUniqueViolation(error)) {
          throw new AppError(
            409,
            'channel_name_taken',
            'このチャンネル名は、すでに使われています。',
          );
        }
        throw error;
      }
    },
  );

  // FR-102: DM の作成。相手は、同じワークスペースの active メンバーだけ(自分自身は不可)。
  // すでにあれば、それを返す(200)。dm_key の一意制約で、同時に作っても 1 つになる
  app.post<{ Params: { ws: string } }>(
    '/api/workspaces/:ws/dms',
    { preHandler: requireMember(db) },
    async (request, reply): Promise<ChannelResponse> => {
      const { userId: targetId } = parseWith(createDmSchema, request.body);
      const me = authOf(request).user.id;
      const workspaceId = workspaceOf(request).workspaceId;
      if (targetId === me) {
        throw new AppError(400, 'bad_request', '自分自身との DM は、作成できません。');
      }
      const [target] = await db
        .select({
          id: users.id,
          username: users.username,
          displayName: users.displayName,
          avatarKey: users.avatarKey,
        })
        .from(memberships)
        .innerJoin(users, eq(users.id, memberships.userId))
        .where(
          and(
            eq(memberships.workspaceId, workspaceId),
            eq(memberships.userId, targetId),
            eq(memberships.status, 'active'),
          ),
        );
      if (!target) {
        throw new AppError(400, 'bad_request', '同じワークスペースのメンバーだけ、指定できます。');
      }
      const peerOf = (u: {
        id: string;
        username: string;
        displayName: string;
        avatarKey: string | null;
      }): DmPeer => ({
        id: u.id,
        username: u.username,
        displayName: u.displayName,
        avatarUrl: avatarUrlFor(u.id, u.avatarKey),
      });
      const dmKey = [me, targetId].sort().join(':');

      let created: ChannelRow;
      try {
        created = await db.transaction(async (tx) => {
          // 2 人の所属の行を共有ロックして、同時のキックとの順序を決める
          for (const id of [me, targetId].sort()) {
            if (!(await isActiveMember(tx, workspaceId, id))) {
              throw new AppError(
                400,
                'bad_request',
                '同じワークスペースのメンバーだけ、指定できます。',
              );
            }
          }
          const [row] = await tx
            .insert(channels)
            .values({ workspaceId, type: 'dm', name: null, createdBy: null, dmKey })
            .returning();
          await addChannelMember(tx, row!.id, me);
          await addChannelMember(tx, row!.id, targetId);
          return row!;
        });
      } catch (error) {
        if (!isUniqueViolation(error)) throw error;
        const [existing] = await db
          .select()
          .from(channels)
          .where(
            and(
              eq(channels.workspaceId, workspaceId),
              eq(channels.type, 'dm'),
              eq(channels.dmKey, dmKey),
            ),
          );
        return toChannelResponse(existing!, peerOf(target));
      }

      // 2 人の全ソケットを、ch ルームに参加させてから(先に更新)、それぞれの user ルームへ通知する(設計書 §6.3)。
      // 相手(peer)は、受け取る人から見たもの
      realtime.joinUser(me, [chRoom(created.id)]);
      realtime.joinUser(targetId, [chRoom(created.id)]);
      const [mine] = await db
        .select({
          id: users.id,
          username: users.username,
          displayName: users.displayName,
          avatarKey: users.avatarKey,
        })
        .from(users)
        .where(eq(users.id, me));
      realtime.emit(userRoom(targetId), 'dm:created', toChannelResponse(created, peerOf(mine!)));
      const body = toChannelResponse(created, peerOf(target));
      realtime.emit(userRoom(me), 'dm:created', body);
      return reply.status(201).send(body);
    },
  );

  // FR-203: 自分が参加しているチャンネル。joinable=1 なら、未参加のパブリックチャンネル
  app.get<{ Params: { ws: string } }>(
    '/api/workspaces/:ws/channels',
    { preHandler: requireMember(db) },
    async (request): Promise<ChannelResponse[]> => {
      const query = parseWith(listQuerySchema, request.query);
      const userId = authOf(request).user.id;
      const workspaceId = workspaceOf(request).workspaceId;
      const mine = db
        .select({ channelId: channelMembers.channelId })
        .from(channelMembers)
        .where(eq(channelMembers.userId, userId));

      const rows = await db
        .select()
        .from(channels)
        .where(
          and(
            eq(channels.workspaceId, workspaceId),
            query.joinable
              ? and(eq(channels.type, 'public'), sql`${channels.id} NOT IN (${mine})`)
              : sql`${channels.id} IN (${mine})`,
          ),
        )
        .orderBy(desc(channels.isDefault), asc(sql`lower(${channels.name})`), asc(channels.id));
      const peers = await loadPeers(
        db,
        userId,
        rows.filter((r) => r.type === 'dm').map((r) => r.id),
      );
      // 参加中のものだけ、未読数とメンション数を数える(未参加のパブリックの一覧は、0)
      const counts = query.joinable
        ? new Map()
        : await loadChannelCounts(db, userId, { workspaceId });
      return rows.map((r) => ({
        ...toChannelResponse(r, peers.get(r.id) ?? null),
        unreadCount: counts.get(r.id)?.unreadCount ?? 0,
        mentionCount: counts.get(r.id)?.mentionCount ?? 0,
        muted: counts.get(r.id)?.muted ?? false,
      }));
    },
  );

  // FR-204, 303: オーナーの管理一覧。プライベートも含めるが、見せるのは名前だけ(内容は見せない)
  app.get<{ Params: { ws: string } }>(
    '/api/workspaces/:ws/channels/admin',
    { preHandler: requireOwner(db) },
    async (request): Promise<AdminChannelResponse[]> => {
      const rows = await db
        .select({
          id: channels.id,
          type: channels.type,
          name: channels.name,
          isDefault: channels.isDefault,
        })
        .from(channels)
        .where(
          and(
            eq(channels.workspaceId, workspaceOf(request).workspaceId),
            sql`${channels.type} <> 'dm'`,
          ),
        )
        .orderBy(desc(channels.isDefault), asc(sql`lower(${channels.name})`), asc(channels.id));
      return rows.map((r) => ({
        id: r.id,
        type: r.type as AdminChannelResponse['type'],
        name: r.name!,
        isDefault: r.isDefault,
      }));
    },
  );

  // FR-203: パブリックチャンネルへの参加。判定の順序は、設計書 §4.4
  app.post<{ Params: { ch: string } }>(
    '/api/channels/:ch/join',
    { preHandler: requireUser(db) },
    async (request): Promise<ChannelResponse> => {
      const userId = authOf(request).user.id;
      const parsed = channelIdSchema.safeParse(request.params.ch);
      if (!parsed.success) throw notFound();

      // (1) チャンネルが存在しない、ワークスペースに所属の行がない、プライベート・DM は、いずれも同じ 404
      const [row] = await db
        .select({ channel: channels, status: memberships.status })
        .from(channels)
        .innerJoin(
          memberships,
          and(eq(memberships.workspaceId, channels.workspaceId), eq(memberships.userId, userId)),
        )
        .where(eq(channels.id, parsed.data));
      if (!row || row.channel.type !== 'public') throw notFound();

      // (2) kicked は 403
      if (row.status !== 'active') {
        throw new AppError(403, 'forbidden', 'このワークスペースは、利用できません。');
      }

      // (3) 参加する(参加済みなら、何もせず成功)。所属の行を共有ロックして、同時のキックとの順序を決める
      // (キックされた後に、ChannelMember が作られて、残らないように)
      const inserted = await db.transaction(async (tx) => {
        if (!(await isActiveMember(tx, row.channel.workspaceId, userId))) {
          throw new AppError(403, 'forbidden', 'このワークスペースは、利用できません。');
        }
        return addChannelMember(tx, row.channel.id, userId);
      });
      const body = toChannelResponse(row.channel);
      // 新しく参加したときだけ、ルームを更新して(先に更新)、通知する(設計書 §6.3)
      if (inserted) {
        await announceJoined(row.channel.id, userId, body);
      }
      return body;
    },
  );

  // FR-403: 自分のミュートの設定・解除(冪等)。そのユーザーだけの設定で、他の参加者・他のチャンネルには、影響しない。
  // 参加者でなければ 404(requireChannel)。ミュートは、既定チャンネル(general)・DM にも、設定できる。
  // 変わったときだけ、自分の全ソケット(別のタブ・端末)へ知らせる
  app.patch<{ Params: { ch: string } }>(
    '/api/channels/:ch/me',
    { preHandler: requireChannel(db) },
    async (request): Promise<SetMutedResponse> => {
      const { muted } = parseWith(setMutedSchema, request.body);
      const channel = channelOf(request);
      const me = authOf(request).user.id;
      const changed = await db
        .update(channelMembers)
        .set({ muted })
        .where(
          and(
            eq(channelMembers.channelId, channel.id),
            eq(channelMembers.userId, me),
            ne(channelMembers.muted, muted),
          ),
        )
        .returning({ userId: channelMembers.userId });
      if (changed.length > 0) {
        realtime.emit(userRoom(me), 'channel:muted', {
          channelId: channel.id,
          workspaceId: channel.workspaceId,
          muted,
        });
      } else {
        // すでに、その状態。同時に退出・キックされていないことを確かめる(参加者でなければ 404)
        const [row] = await db
          .select({ muted: channelMembers.muted })
          .from(channelMembers)
          .where(and(eq(channelMembers.channelId, channel.id), eq(channelMembers.userId, me)));
        if (!row) throw notFound();
      }
      return { muted };
    },
  );

  // FR-203, 204: 退出。(1) 参加者でなければ 404 (2) 既定チャンネル・DM は 400 (3) 退出する
  app.post<{ Params: { ch: string } }>(
    '/api/channels/:ch/leave',
    { preHandler: requireChannel(db) },
    async (request, reply) => {
      const channel = channelOf(request);
      if (channel.isDefault || channel.type === 'dm') {
        throw new AppError(400, 'cannot_leave', 'このチャンネルからは、退出できません。');
      }
      await db
        .delete(channelMembers)
        .where(
          and(
            eq(channelMembers.channelId, channel.id),
            eq(channelMembers.userId, authOf(request).user.id),
          ),
        );
      // ルームから外してから(先に更新)、通知する。外した後なので、member-left は、本人には届かない
      const userId = authOf(request).user.id;
      realtime.leaveUser(userId, [chRoom(channel.id)]);
      realtime.emit(userRoom(userId), 'channel:left', { channelId: channel.id });
      realtime.emit(chRoom(channel.id), 'channel:member-left', { channelId: channel.id, userId });
      return reply.status(204).send();
    },
  );

  // FR-303: チャンネルの削除(オーナーのみ)。判定の順序は、設計書 §4.4。
  // 1 つのトランザクションで、チャンネルの行を削除する(ChannelMember・ThreadMember・メッセージ・返信・リアクション・
  // メンション・添付が、連鎖して消え、添付の実体は、トリガで、削除キューに積まれる)
  app.delete<{ Params: { ch: string } }>(
    '/api/channels/:ch',
    { preHandler: requireUser(db) },
    async (request, reply) => {
      const me = authOf(request).user.id;
      const parsed = channelIdSchema.safeParse(request.params.ch);
      if (!parsed.success) throw notFound();

      // (1) チャンネルが存在しない → 404
      const [channel] = await db.select().from(channels).where(eq(channels.id, parsed.data));
      if (!channel) throw notFound();

      const [membership] = await db
        .select({ role: memberships.role, status: memberships.status })
        .from(memberships)
        .where(and(eq(memberships.workspaceId, channel.workspaceId), eq(memberships.userId, me)));
      const [mine] = await db
        .select({ one: sql<number>`1` })
        .from(channelMembers)
        .where(and(eq(channelMembers.channelId, channel.id), eq(channelMembers.userId, me)));
      const isParticipant = mine !== undefined;
      const isActive = membership?.status === 'active';
      const isOwner = isActive && membership.role === 'owner';

      if (!isOwner) {
        // (2) オーナーでない: 参加者、または、パブリックで active なメンバーなら、存在を知っているので 403。
        // それ以外(非参加のプライベート・DM、別のワークスペース、kicked)は、存在を隠して 404
        if (isParticipant || (channel.type === 'public' && isActive)) {
          throw new AppError(403, 'forbidden', 'この操作は、オーナーだけが行えます。');
        }
        throw notFound();
      }
      // (3) オーナーで、DM → 参加者なら 400、非参加なら 404(DM の存在を隠す)
      if (channel.type === 'dm') {
        if (isParticipant) {
          throw new AppError(400, 'cannot_delete', 'DM は、削除できません。');
        }
        throw notFound();
      }
      // (4) 既定チャンネル(general)→ 400
      if (channel.isDefault) {
        throw new AppError(400, 'cannot_delete', '既定のチャンネルは、削除できません。');
      }

      // (5) 削除する。同じチャンネルへの、投稿と同じ advisory lock を取って、投稿の途中と、順序を決める
      const deleted = await db.transaction(async (tx) => {
        await tx.execute(sql`SELECT pg_advisory_xact_lock(${channelLockKey(channel.id)})`);
        const rows = await tx
          .delete(channels)
          .where(eq(channels.id, channel.id))
          .returning({ id: channels.id });
        return rows.length > 0;
      });
      // 同時に、すでに削除された
      if (!deleted) throw notFound();

      // 先に通知してから(全員を外すと、誰にも届かないため)、全員を ch ルームから外す(§6.3)。
      // パブリックは ws ルーム、プライベートは ch ルームへ
      realtime.emit(
        channel.type === 'public' ? wsRoom(channel.workspaceId) : chRoom(channel.id),
        'channel:deleted',
        { channelId: channel.id, workspaceId: channel.workspaceId },
      );
      realtime.closeRoom(chRoom(channel.id));
      onStorageDeletionQueued?.();
      return reply.status(204).send();
    },
  );

  // 参加者の一覧。q で、ユーザー名・表示名の前方一致で絞り込める(メンション候補。FR-109)
  app.get<{ Params: { ch: string } }>(
    '/api/channels/:ch/members',
    { preHandler: requireChannel(db) },
    async (request): Promise<ChannelMemberResponse[]> => {
      const { q } = parseWith(membersQuerySchema, request.query);
      const channel = channelOf(request);
      const prefix = q ? `${escapeLike(q)}%` : undefined;

      const rows = await db
        .select({
          id: users.id,
          username: users.username,
          displayName: users.displayName,
          statusText: users.statusText,
          avatarKey: users.avatarKey,
        })
        .from(channelMembers)
        .innerJoin(users, eq(users.id, channelMembers.userId))
        // 念のため、ワークスペースに active で所属している人だけ(キックの取りこぼしを、見せない)
        .innerJoin(
          memberships,
          and(
            eq(memberships.workspaceId, channel.workspaceId),
            eq(memberships.userId, channelMembers.userId),
            eq(memberships.status, 'active'),
          ),
        )
        .where(
          and(
            eq(channelMembers.channelId, channel.id),
            prefix
              ? sql`(${ilike(users.username, prefix)} OR ${ilike(users.displayName, prefix)})`
              : undefined,
          ),
        )
        .orderBy(asc(channelMembers.joinedAt), asc(users.id));
      return rows.map((r) => ({
        id: r.id,
        username: r.username,
        displayName: r.displayName,
        statusText: r.statusText,
        avatarUrl: avatarUrlFor(r.id, r.avatarKey),
      }));
    },
  );

  // FR-204: プライベートチャンネルへの招待。判定の順序は、設計書 §4.4
  app.post<{ Params: { ch: string } }>(
    '/api/channels/:ch/members',
    { preHandler: requireUser(db) },
    async (request, reply) => {
      const { userId: targetId } = parseWith(addChannelMemberSchema, request.body);
      const me = authOf(request).user.id;
      const parsed = channelIdSchema.safeParse(request.params.ch);
      if (!parsed.success) throw notFound();

      // (1) チャンネルが存在しない → 404
      const [channel] = await db.select().from(channels).where(eq(channels.id, parsed.data));
      if (!channel) throw notFound();

      const [mine] = await db
        .select({ one: sql<number>`1` })
        .from(channelMembers)
        .where(and(eq(channelMembers.channelId, channel.id), eq(channelMembers.userId, me)));
      const isParticipant = mine !== undefined;
      const [membership] = await db
        .select({ role: memberships.role, status: memberships.status })
        .from(memberships)
        .where(and(eq(memberships.workspaceId, channel.workspaceId), eq(memberships.userId, me)));
      const isOwner = membership?.role === 'owner' && membership.status === 'active';

      // (2) 参加者でも、active なオーナーでもない(別のワークスペース、kicked を含む) → 404
      if (!isParticipant && !isOwner) throw notFound();
      // (3) オーナーで、参加者でなく、DM → 404(DM の存在を隠す)
      if (!isParticipant && channel.type === 'dm') throw notFound();
      // (4) DM またはパブリック → 400
      if (channel.type !== 'private') {
        throw new AppError(400, 'bad_request', 'プライベートチャンネルにだけ、招待できます。');
      }
      // (5)(6) 作成者でもオーナーでもない(参加者だけ) → 403。作成者は、参加者である間だけ有効
      const isCreator = channel.createdBy === me && isParticipant;
      if (!isCreator && !isOwner) {
        throw new AppError(403, 'forbidden', 'この操作は、作成者かオーナーだけが行えます。');
      }
      // (7) オーナーで、参加者でなく、自分自身を追加しようとした → 403
      if (!isParticipant && targetId === me) {
        throw new AppError(403, 'forbidden', 'オーナーは、自分自身を追加できません。');
      }
      // (8) 対象が、同じワークスペースの active メンバーでない → 400
      const [target] = await db
        .select({ one: sql<number>`1` })
        .from(memberships)
        .where(
          and(
            eq(memberships.workspaceId, channel.workspaceId),
            eq(memberships.userId, targetId),
            eq(memberships.status, 'active'),
          ),
        );
      if (!target) {
        throw new AppError(
          400,
          'bad_request',
          '招待できるのは、同じワークスペースのメンバーだけです。',
        );
      }
      // (9) 招待する(すでに参加していれば、成功)。対象の所属の行を共有ロックして、同時のキックとの順序を決める
      const inserted = await db.transaction(async (tx) => {
        if (!(await isActiveMember(tx, channel.workspaceId, targetId))) {
          throw new AppError(
            400,
            'bad_request',
            '招待できるのは、同じワークスペースのメンバーだけです。',
          );
        }
        return addChannelMember(tx, channel.id, targetId);
      });
      if (inserted) {
        await announceJoined(channel.id, targetId, toChannelResponse(channel));
      }
      return reply.status(204).send();
    },
  );
}
