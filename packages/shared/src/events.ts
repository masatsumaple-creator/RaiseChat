import type { ChannelMemberResponse, ChannelResponse } from './channel';
import type { ReactionSummary } from './emoji';
import type { MentionCreatedPayload } from './mention';
import type { MessageResponse } from './message';
import type { MemberResponse, WorkspaceResponse } from './workspace';

/** user:updated のペイロード(表示名・アバター・ステータスの変更。FR-004) */
export interface UserUpdatedPayload {
  id: string;
  username: string;
  displayName: string;
  statusText: string;
  avatarUrl: string | null;
}

/** read:updated のペイロード: チャンネルの既読と、スレッドの既読(FR-401) */
export type ReadUpdatedPayload =
  | {
      kind: 'channel';
      channelId: string;
      workspaceId: string;
      lastReadMessageId: number;
      unreadCount: number;
      mentionCount: number;
    }
  | {
      kind: 'thread';
      /** スレッドの親(トップレベル)の ID */
      rootId: number;
      channelId: string;
      workspaceId: string;
      /** 自分が ThreadMember なら、更新後の既読位置。そうでなければ null(メンションの既読だけ) */
      lastReadMessageId: number | null;
      /** そのスレッドの、未読の返信の数 */
      unreadCount: number;
      /** そのチャンネルの、未読のメンション数(スレッドの返信内のメンションを既読にした結果) */
      mentionCount: number;
    };

/** reaction:added / reaction:removed のペイロード */
export interface ReactionEventPayload extends ReactionSummary {
  messageId: number;
  channelId: string;
}

/**
 * サーバーからクライアントへのイベント(設計書 §6.4。フェーズ 2 の分)。
 * ペイロードは、REST の応答と同じ形にする。クライアントからサーバーへのイベントは、設けない(§6)。
 */
export interface ServerToClientEvents {
  'message:created': (message: MessageResponse) => void;
  /** トップレベルのメッセージの編集 */
  'message:updated': (message: MessageResponse) => void;
  /** トップレベルのメッセージの削除(本文は含まない)。返信が残っていれば、画面は「削除されました」と表示する */
  'message:deleted': (payload: { id: number; channelId: string; replyCount: number }) => void;
  /** スレッドの返信の投稿。親の返信数(この返信を含む)つき。トップレベルの message:created は送らない */
  'thread:reply-created': (payload: { reply: MessageResponse; replyCount: number }) => void;
  /**
   * リアクションの付与・解除(トップレベルも、返信も)。その絵文字の、いまの状態(件数と付けた人)を送る。
   * 件数が 0 なら、その絵文字は、メッセージから外す(冪等に適用できるよう、差分ではなく、状態を送る。設計書 §6.5)
   */
  'reaction:added': (payload: ReactionEventPayload) => void;
  'reaction:removed': (payload: ReactionEventPayload) => void;
  /** スレッドの返信の編集(返信の編集・削除では、message:* は送らない。設計書 §10 の T17) */
  'thread:reply-updated': (message: MessageResponse) => void;
  /** スレッドの返信の削除(本文は含まない)。親の返信数つき */
  'thread:reply-deleted': (payload: {
    id: number;
    channelId: string;
    parentId: number;
    replyCount: number;
  }) => void;
  /** メンションされた人にだけ届く(user ルーム)。投稿・編集で、新しく加わった人のみ */
  'mention:created': (payload: MentionCreatedPayload) => void;
  /** DM の作成(2 人の user ルームへ。peer は、受け取る人から見た相手) */
  'dm:created': (channel: ChannelResponse) => void;
  'workspace:added': (workspace: WorkspaceResponse) => void;
  /** キック(FR-302)。キックされた人の user ルームへ。クライアントは、そのワークスペースの表示を閉じる */
  'workspace:removed': (payload: { workspaceId: string }) => void;
  /** キック。ws ルームへ(メンバー一覧から外す) */
  'member:removed': (payload: { workspaceId: string; userId: string }) => void;
  /** チャンネルの削除(FR-303)。パブリックは ws ルームへ、プライベートは ch ルームへ。クライアントは、サイドバーから外す */
  'channel:deleted': (payload: { channelId: string; workspaceId: string }) => void;
  /** 既読位置の更新(自分の user ルームへ。別のタブ・端末の表示を同期する。FR-401)。更新後の数つき */
  'read:updated': (payload: ReadUpdatedPayload) => void;
  /** ミュートの設定・解除(自分の user ルームへ。別のタブ・端末の表示を同期する。FR-403) */
  'channel:muted': (payload: { channelId: string; workspaceId: string; muted: boolean }) => void;
  'member:joined': (payload: { workspaceId: string; member: MemberResponse }) => void;
  'channel:created': (channel: ChannelResponse) => void;
  'channel:added': (channel: ChannelResponse) => void;
  'channel:member-joined': (payload: { channelId: string; user: ChannelMemberResponse }) => void;
  'channel:left': (payload: { channelId: string }) => void;
  'channel:member-left': (payload: { channelId: string; userId: string }) => void;
  'user:updated': (user: UserUpdatedPayload) => void;
}

/** クライアントからサーバーへ送るイベントは、ない */
export type ClientToServerEvents = Record<string, never>;
