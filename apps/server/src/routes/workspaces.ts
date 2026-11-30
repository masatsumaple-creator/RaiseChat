import { addChannelMember } from '../channels/members';
import {
  createWorkspaceSchema,
  type MemberResponse,
  type WorkspaceResponse,
  type WorkspaceRole,
  type WorkspaceSummaryResponse,
} from '@raisechat/shared';
import { and, asc, eq, sql } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import { authOf, requireUser } from '../auth/guards';
import { requireMember, workspaceOf } from '../auth/workspace-guards';
import type { Db } from '../db/client';
import { channels, memberships, users, workspaces } from '../db/schema';
import { parseWith } from '../errors';
import { avatarUrlFor } from '../profile/avatar';
import { chRoom, userRoom, wsRoom, type Realtime } from '../realtime/realtime';

/** 既定チャンネルの名前(FR-201) */
export const DEFAULT_CHANNEL_NAME = 'general';

export interface WorkspaceRouteDeps {
  db: Db;
  realtime: Realtime;
}

export function registerWorkspaceRoutes(app: FastifyInstance, deps: WorkspaceRouteDeps): void {
  const { db, realtime } = deps;

  // FR-206、207: 自分が active に所属しているワークスペースの一覧(古い順)。
  // 切り替えの、横断のバッジのために、ワークスペースごとの、未読のメンション数と、未読の有無を含む。
  // kicked のワークスペースは、一覧にも、集計にも、入らない。ワークスペースの数に、問い合わせの回数が、比例しない(1 回)
  app.get(
    '/api/workspaces',
    { preHandler: requireUser(db) },
    async (request): Promise<WorkspaceSummaryResponse[]> => {
      const me = authOf(request).user.id;
      const rows = (await db.execute(sql`
        SELECT w.id AS id, w.name AS name, ms.role AS role,
               -- 未読の、自分宛のメンション(参加しているチャンネル・DM のもの。削除済みのメッセージのものは、数えない)
               (SELECT count(*)::int
                  FROM mentions mn
                  JOIN messages m ON m.id = mn.message_id AND m.deleted_at IS NULL
                  JOIN channels c ON c.id = m.channel_id AND c.workspace_id = w.id
                  JOIN channel_members cm ON cm.channel_id = c.id AND cm.user_id = ${me}::uuid
                 WHERE mn.user_id = ${me}::uuid AND mn.read_at IS NULL) AS mention_count,
               -- 未読のトップレベルのメッセージ、または、参加しているスレッドの未読の返信が、あるか
               (EXISTS (SELECT 1
                          FROM channel_members cm
                          JOIN channels c ON c.id = cm.channel_id AND c.workspace_id = w.id
                          JOIN messages m ON m.channel_id = cm.channel_id
                           AND m.parent_id IS NULL AND m.deleted_at IS NULL
                           AND m.user_id <> ${me}::uuid AND m.id > cm.last_read_message_id
                         WHERE cm.user_id = ${me}::uuid AND cm.muted = false)
                OR EXISTS (SELECT 1
                             FROM thread_members tm
                             JOIN messages root ON root.id = tm.root_message_id
                             JOIN channels c ON c.id = root.channel_id AND c.workspace_id = w.id
                             JOIN channel_members cm ON cm.channel_id = c.id
                              AND cm.user_id = ${me}::uuid AND cm.muted = false
                             JOIN messages r ON r.parent_id = tm.root_message_id
                              AND r.deleted_at IS NULL AND r.user_id <> ${me}::uuid
                              AND r.id > tm.last_read_message_id
                            WHERE tm.user_id = ${me}::uuid)) AS has_unread
          FROM memberships ms
          JOIN workspaces w ON w.id = ms.workspace_id
         WHERE ms.user_id = ${me}::uuid AND ms.status = 'active'
         ORDER BY ms.joined_at ASC, w.id ASC
      `)) as unknown as Array<{
        id: string;
        name: string;
        role: string;
        mention_count: number;
        has_unread: boolean;
      }>;
      return rows.map((r) => ({
        id: r.id,
        name: r.name,
        role: r.role as WorkspaceRole,
        mentionCount: r.mention_count,
        hasUnread: r.has_unread,
      }));
    },
  );

  // FR-201: 作成。作成者がオーナーになり、既定チャンネル(general)と、作成者のその参加が作られる。
  // すべて 1 つのトランザクション(general のない、ワークスペースを残さない)
  app.post(
    '/api/workspaces',
    { preHandler: requireUser(db) },
    async (request, reply): Promise<WorkspaceResponse> => {
      const { name } = parseWith(createWorkspaceSchema, request.body);
      const userId = authOf(request).user.id;

      const workspace = await db.transaction(async (tx) => {
        // workspaces と、オーナーの membership は、相互に参照する(外部キーの検査は、コミットまで遅れる)
        const [created] = await tx.insert(workspaces).values({ name, ownerId: userId }).returning();
        await tx.insert(memberships).values({
          workspaceId: created!.id,
          userId,
          role: 'owner',
          status: 'active',
        });
        const [general] = await tx
          .insert(channels)
          .values({
            workspaceId: created!.id,
            type: 'public',
            name: DEFAULT_CHANNEL_NAME,
            createdBy: userId,
            isDefault: true,
          })
          .returning({ id: channels.id });
        await addChannelMember(tx, general!.id, userId);
        return { workspace: created!, generalId: general!.id };
      });

      const body: WorkspaceResponse = {
        id: workspace.workspace.id,
        name: workspace.workspace.name,
        role: 'owner',
      };
      // コミットの後に、作成者の全ソケットを、ws ルームと general の ch ルームに参加させ(先に更新)、
      // 別のタブの表示のために、workspace:added を送る(設計書 §6.3)
      realtime.joinUser(userId, [wsRoom(body.id), chRoom(workspace.generalId)]);
      realtime.emit(userRoom(userId), 'workspace:added', body);
      return reply.status(201).send(body);
    },
  );

  // FR-206: ワークスペースの情報
  app.get<{ Params: { ws: string } }>(
    '/api/workspaces/:ws',
    { preHandler: requireMember(db) },
    async (request): Promise<WorkspaceResponse> => {
      const ctx = workspaceOf(request);
      return { id: ctx.workspaceId, name: ctx.name, role: ctx.role };
    },
  );

  // active なメンバーの一覧(表示名・アバター・ステータス。FR-004)。kicked は含めない
  app.get<{ Params: { ws: string } }>(
    '/api/workspaces/:ws/members',
    { preHandler: requireMember(db) },
    async (request): Promise<MemberResponse[]> => {
      const rows = await db
        .select({
          id: users.id,
          username: users.username,
          displayName: users.displayName,
          statusText: users.statusText,
          avatarKey: users.avatarKey,
          role: memberships.role,
        })
        .from(memberships)
        .innerJoin(users, eq(users.id, memberships.userId))
        .where(
          and(
            eq(memberships.workspaceId, workspaceOf(request).workspaceId),
            eq(memberships.status, 'active'),
          ),
        )
        .orderBy(asc(memberships.joinedAt), asc(users.id));
      return rows.map((r) => ({
        id: r.id,
        username: r.username,
        displayName: r.displayName,
        statusText: r.statusText,
        avatarUrl: avatarUrlFor(r.id, r.avatarKey),
        role: r.role as WorkspaceRole,
      }));
    },
  );
}
