import { z } from 'zod';
import { codePointLength } from './text';

/** ワークスペース名の上限(設計書 §2。DB の CHECK と同じ。コードポイント数) */
export const WORKSPACE_NAME_MAX_LENGTH = 50;

/** 改行やタブなどの制御文字を含まない(1 行の表示のため) */
const NO_CONTROL_CHARS = /^[^\p{Cc}]*$/u;

/** POST /workspaces の本文(FR-201)。余分な項目は拒否する */
export const createWorkspaceSchema = z.strictObject({
  name: z
    .string()
    .trim()
    .refine((v) => codePointLength(v) >= 1, { message: 'ワークスペース名を入力してください' })
    .refine((v) => codePointLength(v) <= WORKSPACE_NAME_MAX_LENGTH, {
      message: `ワークスペース名は ${WORKSPACE_NAME_MAX_LENGTH} 文字以下にしてください`,
    })
    .refine((v) => NO_CONTROL_CHARS.test(v), {
      message: 'ワークスペース名に、制御文字は使えません',
    }),
});
export type CreateWorkspaceRequest = z.infer<typeof createWorkspaceSchema>;

export type WorkspaceRole = 'owner' | 'member';

/** ワークスペースの情報(一覧・作成・個別の取得で共通) */
export interface WorkspaceResponse {
  id: string;
  name: string;
  /** 呼び出し者の役割 */
  role: WorkspaceRole;
}

/**
 * ワークスペースの一覧(GET /workspaces)の 1 件。切り替えの、横断のバッジ(FR-207)のために、
 * 未読のメンション数と、未読の有無を含む(自分が参加しているチャンネル・DM・スレッドの分だけ)
 */
export interface WorkspaceSummaryResponse extends WorkspaceResponse {
  /** 未読の、自分宛のメンションの数 */
  mentionCount: number;
  /** 未読のメッセージ(トップレベル)か、未読のスレッドの返信が、あるか(ドット表示) */
  hasUnread: boolean;
}

/** ワークスペースのメンバー(GET /workspaces/:ws/members) */
export interface MemberResponse {
  id: string;
  username: string;
  displayName: string;
  statusText: string;
  avatarUrl: string | null;
  role: WorkspaceRole;
}

/** キック済みのユーザー(GET /workspaces/:ws/kicked。FR-304) */
export interface KickedMemberResponse {
  id: string;
  username: string;
  displayName: string;
  avatarUrl: string | null;
}
