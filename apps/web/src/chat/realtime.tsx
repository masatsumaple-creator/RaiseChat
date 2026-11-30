import type {
  ChannelResponse,
  MeResponse,
  MentionCreatedPayload,
  ServerToClientEvents,
  ThreadSummary,
  WorkspaceResponse,
  WorkspaceSummaryResponse,
} from '@raisechat/shared';
import { useQueryClient, type QueryClient } from '@tanstack/react-query';
import { createContext, useContext, useEffect, useRef, useState, type ReactNode } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import {
  browserNotification,
  permissionState,
  shouldNotifyMention,
  showMentionNotification,
} from './notification';
import { pathAfterChannelDeleted, pathAfterWorkspaceRemoved } from './realtime-routing';
import { io, type Socket } from 'socket.io-client';
import {
  adminChannelsKey,
  channelMembersKey,
  channelsKey,
  messagesKey,
  threadsKey,
} from '../api/channels';
import { ME_QUERY_KEY } from '../api/me';
import { kickedKey, membersKey, workspaceKey, WORKSPACES_KEY } from '../api/workspaces';
import { clearLastWorkspace, getLastWorkspace } from '../auth/last-workspace';
import {
  addMessage,
  applyMessageDeleted,
  applyReaction,
  keepFirstPage,
  replaceMessage,
  setReplyCount,
  updateAuthor,
  type MessagesData,
} from './cache';
import {
  addReply,
  applyReactionToReplies,
  markParentDeleted,
  removeReply,
  replaceParent,
  replaceReply,
  updateReplyAuthor,
  type RepliesData,
} from './replies-cache';
import {
  addChannelMention,
  addChannelUnread,
  isChannelMuted,
  setChannelMuted,
  addWorkspaceMention,
  applyThreadReply,
  markWorkspaceUnread,
  setChannelCounts,
  setThreadUnread,
} from './unread-cache';
import { isViewingChannelLatest, isViewingThread } from './view-state';

export type ConnectionStatus = 'connecting' | 'connected' | 'disconnected';

const ConnectionContext = createContext<ConnectionStatus>('connecting');

/** 画面に出す案内(キックされた・チャンネルが削除された。閉じるまで出す) */
const NoticeContext = createContext<{ notice: string | null; dismiss: () => void }>({
  notice: null,
  dismiss: () => undefined,
});

export function useNotice() {
  return useContext(NoticeContext);
}

/** WebSocket の接続の状態(切れているときに、画面で知らせるため) */
export function useConnectionStatus(): ConnectionStatus {
  return useContext(ConnectionContext);
}

/** サーバーに強制的に切られたあとに、つなぎ直すまでの待ち(ミリ秒) */
const RECONNECT_AFTER_SERVER_DISCONNECT_MS = 3000;

/**
 * 受信したイベントを、クエリのキャッシュに反映する(設計書 §6.4)。
 * 未読数は、フェーズ 5 で扱う。ここでは、一覧を取り直す(無効化する)か、メッセージを加えるだけにする。
 */
/** チャンネル・DM の一覧(channelsKey(ワークスペース))だけに、関数を適用する(管理の一覧・参加できる一覧には、触れない) */
export function updateChannelLists(
  queryClient: QueryClient,
  fn: (list: ChannelResponse[] | undefined) => ChannelResponse[] | undefined,
) {
  queryClient.setQueriesData<ChannelResponse[]>(
    { queryKey: ['channels'], predicate: (q) => q.queryKey.length === 2 },
    fn,
  );
}

/**
 * 他の人の新しいメッセージで、そのチャンネルのワークスペースを、未読ありにする(横断のバッジのドット。FR-207)。
 * チャンネルが、どのワークスペースのものか分からない(まだ開いていない)ときは、一覧を取り直す。
 */
function markUnreadInWorkspaceList(queryClient: QueryClient, channelId: string) {
  const workspaceId = workspaceOfChannel(queryClient, channelId);
  if (workspaceId === '') {
    void queryClient.invalidateQueries({ queryKey: WORKSPACES_KEY, exact: true });
    return;
  }
  queryClient.setQueryData<WorkspaceSummaryResponse[]>(WORKSPACES_KEY, (list) =>
    markWorkspaceUnread(list, workspaceId),
  );
}

/** キャッシュにある一覧で、そのチャンネルが、ミュート中か */
function channelIsMuted(queryClient: QueryClient, channelId: string): boolean {
  const lists = queryClient.getQueriesData<ChannelResponse[]>({
    queryKey: ['channels'],
    predicate: (q) => q.queryKey.length === 2,
  });
  return lists.some(([, list]) => isChannelMuted(list, channelId));
}

/** 未読数・メンション数・スレッドの未読を、サーバーから取り直す(削除など、足し引きでは分からないとき) */
function refetchCounts(queryClient: QueryClient) {
  void queryClient.invalidateQueries({
    queryKey: ['channels'],
    predicate: (q) => q.queryKey.length === 2,
  });
  void queryClient.invalidateQueries({ queryKey: ['threads'] });
  void queryClient.invalidateQueries({ queryKey: WORKSPACES_KEY, exact: true });
}

/** キャッシュにあるチャンネルの一覧から、そのチャンネルのワークスペースの ID を引く(なければ、空の文字列) */
function workspaceOfChannel(queryClient: QueryClient, channelId: string): string {
  const lists = queryClient.getQueriesData<ChannelResponse[]>({
    queryKey: ['channels'],
    predicate: (q) => q.queryKey.length === 2,
  });
  for (const [, list] of lists) {
    const found = list?.find((c) => c.id === channelId);
    if (found) return found.workspaceId;
  }
  return '';
}

/** 画面の移動と、案内は、画面の側で行う(ルーターを使うため)。キャッシュの更新は、applyServerEvents が行う */
export interface ServerEventHandlers {
  /** キックされた(workspace:removed)。name は、キャッシュにあったワークスペースの名前 */
  onWorkspaceRemoved?: (workspaceId: string, name: string | undefined) => void;
  /** チャンネルが削除された(channel:deleted)。name は、キャッシュにあったチャンネルの名前 */
  onChannelDeleted?: (channelId: string, workspaceId: string, name: string | undefined) => void;
  /** 自分宛のメンション(mention:created)。ブラウザの通知を出すか、画面の側で判断する */
  onMention?: (payload: MentionCreatedPayload) => void;
}

export function applyServerEvents(
  socket: Socket<ServerToClientEvents>,
  queryClient: QueryClient,
  handlers: ServerEventHandlers = {},
) {
  socket.on('message:created', (message) => {
    // 未読数: 他の人の投稿で、いま、そのチャンネルの最新を見ているとき(見ている間は、既読にするため)を除いて、足す
    // ミュート中のチャンネルは、足さない(メンションは、mention:created で足す。FR-403)
    if (
      message.author.id !== queryClient.getQueryData<MeResponse>(ME_QUERY_KEY)?.id &&
      !isViewingChannelLatest(message.channelId) &&
      !channelIsMuted(queryClient, message.channelId)
    ) {
      updateChannelLists(queryClient, (list) => addChannelUnread(list, message.channelId));
      markUnreadInWorkspaceList(queryClient, message.channelId);
    }
    const key = messagesKey(message.channelId);
    if (queryClient.getQueryData<MessagesData>(key) === undefined) {
      // 一覧を取得している最中(チャンネルを開いた直後)かもしれない。その応答は、この投稿より前の状態を
      // 読んでいる可能性がある。データがまだないクエリは、無効化しても、進行中の取得が使い続けられる
      // (取り直されない)ため、先に取得を取り消してから、取り直す。
      // 開いていない(キャッシュがない)チャンネルは、何も起きない
      void queryClient
        .cancelQueries({ queryKey: key })
        .then(() => queryClient.invalidateQueries({ queryKey: key }));
      return;
    }
    // 冪等: 投稿の応答でも加えるため、同じ ID は加えない
    queryClient.setQueryData<MessagesData>(key, (data) => addMessage(data, message));
  });
  socket.on('message:updated', (message) => {
    // スレッドのパネルに開いている親も、置き換える
    queryClient.setQueriesData<RepliesData>({ queryKey: ['replies'] }, (data) =>
      replaceParent(data, message),
    );
    queryClient.setQueryData<MessagesData>(messagesKey(message.channelId), (data) =>
      replaceMessage(data, message),
    );
  });
  socket.on('message:deleted', ({ id, channelId, replyCount }) => {
    // 未読数・メンション数は、削除で変わるため、取り直す(設計書 §6.4)
    refetchCounts(queryClient);
    queryClient.setQueriesData<RepliesData>({ queryKey: ['replies'] }, (data) =>
      markParentDeleted(data, { id, replyCount }),
    );
    queryClient.setQueryData<MessagesData>(messagesKey(channelId), (data) =>
      applyMessageDeleted(data, { id, replyCount }),
    );
  });
  socket.on('thread:reply-created', ({ reply, replyCount }) => {
    if (reply.parentId === null) return;
    // スレッドの未読: 一覧にあるスレッドは、他の人の返信で、未読に足す(いま、そのスレッドのパネルを見ているときを除く)。
    // 一覧にないスレッドは、自分が参加者になったかが分からない(親の投稿者は、最初の返信で参加者になる)ので、取り直す
    let found = true;
    queryClient.setQueryData<ThreadSummary[]>(
      threadsKey(workspaceOfChannel(queryClient, reply.channelId)),
      (threads) => {
        const result = applyThreadReply(
          threads,
          { id: reply.id, parentId: reply.parentId, authorId: reply.author.id },
          replyCount,
          queryClient.getQueryData<MeResponse>(ME_QUERY_KEY)?.id,
          !isViewingThread(reply.parentId!),
        );
        found = result.found;
        return result.threads;
      },
    );
    if (!found) void queryClient.invalidateQueries({ queryKey: ['threads'] });
    if (reply.author.id !== queryClient.getQueryData<MeResponse>(ME_QUERY_KEY)?.id) {
      void queryClient.invalidateQueries({ queryKey: WORKSPACES_KEY, exact: true });
    }
    // 開いているスレッドのパネルにも、加える(冪等)
    queryClient.setQueriesData<RepliesData>({ queryKey: ['replies'] }, (data) =>
      addReply(data, reply, replyCount),
    );
    queryClient.setQueryData<MessagesData>(messagesKey(reply.channelId), (data) =>
      setReplyCount(data, reply.parentId!, replyCount),
    );
  });
  // 返信は、一覧に出ない。親の返信数だけを更新する(返信の一覧は、スレッドの画面で扱う)
  socket.on('thread:reply-updated', (reply) => {
    queryClient.setQueriesData<RepliesData>({ queryKey: ['replies'] }, (data) =>
      replaceReply(data, reply),
    );
  });
  socket.on('thread:reply-deleted', ({ id, channelId, parentId, replyCount }) => {
    refetchCounts(queryClient);
    queryClient.setQueriesData<RepliesData>({ queryKey: ['replies'] }, (data) =>
      removeReply(data, { id, parentId, replyCount }),
    );
    queryClient.setQueryData<MessagesData>(messagesKey(channelId), (data) =>
      setReplyCount(data, parentId, replyCount),
    );
  });
  // 差分ではなく、その絵文字の、いまの状態が届く(冪等)
  for (const event of ['reaction:added', 'reaction:removed'] as const) {
    socket.on(event, (payload) => {
      queryClient.setQueryData<MessagesData>(messagesKey(payload.channelId), (data) =>
        applyReaction(data, payload),
      );
      queryClient.setQueriesData<RepliesData>({ queryKey: ['replies'] }, (data) =>
        applyReactionToReplies(data, payload),
      );
    });
  }
  socket.on('workspace:added', () => {
    void queryClient.invalidateQueries({ queryKey: WORKSPACES_KEY });
  });
  socket.on('member:joined', ({ workspaceId }) => {
    void queryClient.invalidateQueries({ queryKey: membersKey(workspaceId) });
  });
  // DM の作成(自分が作った別のタブにも、相手にも届く)。一覧を取り直すと、サイドバーに出る
  socket.on('dm:created', (channel) => {
    void queryClient.invalidateQueries({ queryKey: channelsKey(channel.workspaceId) });
  });
  // キックされた(FR-302): そのワークスペースの表示を閉じる(他のワークスペースは、そのまま)。
  // 画面の移動・案内を先に行ってから、そのワークスペースのキャッシュを捨てる
  socket.on('workspace:removed', ({ workspaceId }) => {
    const name = queryClient.getQueryData<WorkspaceResponse>(workspaceKey(workspaceId))?.name;
    // ホームへ移ったときに、古い一覧に、そのワークスペースが残っていると、そこへ戻ってしまうため、先に、一覧から外す
    queryClient.setQueryData<WorkspaceResponse[]>(WORKSPACES_KEY, (list) =>
      list?.filter((w) => w.id !== workspaceId),
    );
    handlers.onWorkspaceRemoved?.(workspaceId, name);
    const channels = queryClient.getQueryData<ChannelResponse[]>(channelsKey(workspaceId)) ?? [];
    for (const c of channels) {
      queryClient.removeQueries({ queryKey: messagesKey(c.id) });
      queryClient.removeQueries({ queryKey: channelMembersKey(c.id) });
    }
    queryClient.removeQueries({ queryKey: workspaceKey(workspaceId) });
    queryClient.removeQueries({ queryKey: channelsKey(workspaceId) });
    if (getLastWorkspace() === workspaceId) clearLastWorkspace();
    void queryClient.invalidateQueries({ queryKey: WORKSPACES_KEY, exact: true });
  });
  // 自分以外がキックされた(ws ルームの全員へ): メンバー一覧と、キック済みの一覧を取り直す
  socket.on('member:removed', ({ workspaceId }) => {
    void queryClient.invalidateQueries({ queryKey: membersKey(workspaceId) });
    void queryClient.invalidateQueries({ queryKey: kickedKey(workspaceId) });
  });
  // チャンネルの削除(FR-303): サイドバー・管理の一覧から外し、そのチャンネルのキャッシュを捨てる
  socket.on('channel:deleted', ({ channelId, workspaceId }) => {
    const channels = queryClient.getQueryData<ChannelResponse[]>(channelsKey(workspaceId)) ?? [];
    const name = channels.find((c) => c.id === channelId)?.name ?? undefined;
    handlers.onChannelDeleted?.(channelId, workspaceId, name);
    queryClient.removeQueries({ queryKey: messagesKey(channelId) });
    queryClient.removeQueries({ queryKey: channelMembersKey(channelId) });
    void queryClient.invalidateQueries({ queryKey: channelsKey(workspaceId) });
    void queryClient.invalidateQueries({ queryKey: adminChannelsKey(workspaceId) });
  });
  // 自分宛のメンション(FR-402): そのチャンネルの、メンション数に足す
  socket.on('mention:created', (payload) => {
    const { channelId, workspaceId } = payload;
    updateChannelLists(queryClient, (list) => addChannelMention(list, channelId));
    // 横断のバッジ(ワークスペースのメンション数)にも、足す。サーバーの値は、あとで取り直して、置き換える
    queryClient.setQueryData<WorkspaceSummaryResponse[]>(WORKSPACES_KEY, (list) =>
      addWorkspaceMention(list, workspaceId),
    );
    void queryClient.invalidateQueries({ queryKey: WORKSPACES_KEY, exact: true });
    // ブラウザの通知は、画面の側で行う(許可・表示中かの判断と、通知を押したときの移動のため)
    handlers.onMention?.(payload);
  });
  // 既読位置の更新(別のタブ・端末の既読を、反映する。サーバーの値で置き換えるので、冪等)
  socket.on('read:updated', (payload) => {
    updateChannelLists(queryClient, (list) =>
      setChannelCounts(
        list,
        payload.channelId,
        payload.kind === 'channel'
          ? { unreadCount: payload.unreadCount, mentionCount: payload.mentionCount }
          : { mentionCount: payload.mentionCount },
      ),
    );
    if (payload.kind === 'thread') {
      queryClient.setQueryData<ThreadSummary[]>(threadsKey(payload.workspaceId), (threads) =>
        setThreadUnread(threads, payload.rootId, payload.unreadCount),
      );
    }
    void queryClient.invalidateQueries({ queryKey: WORKSPACES_KEY, exact: true });
  });
  // ミュートの設定・解除(別のタブ・端末の操作も、反映する)。ミュート中は、未読を足さずに、数が実際とずれるため、
  // 一覧(未読数)と、横断のバッジを、サーバーの値で取り直す
  socket.on('channel:muted', ({ channelId, workspaceId, muted }) => {
    updateChannelLists(queryClient, (list) => setChannelMuted(list, channelId, muted));
    void queryClient.invalidateQueries({ queryKey: channelsKey(workspaceId) });
    void queryClient.invalidateQueries({ queryKey: WORKSPACES_KEY, exact: true });
  });
  socket.on('channel:created', (channel) => {
    void queryClient.invalidateQueries({ queryKey: channelsKey(channel.workspaceId) });
  });
  socket.on('channel:added', (channel) => {
    void queryClient.invalidateQueries({ queryKey: channelsKey(channel.workspaceId) });
    void queryClient.invalidateQueries({ queryKey: channelMembersKey(channel.id) });
  });
  socket.on('channel:member-joined', ({ channelId }) => {
    void queryClient.invalidateQueries({ queryKey: channelMembersKey(channelId) });
  });
  socket.on('channel:left', () => {
    // ペイロードに、ワークスペースの ID がないため、すべてのチャンネル一覧を取り直す
    void queryClient.invalidateQueries({ queryKey: ['channels'] });
  });
  socket.on('channel:member-left', ({ channelId }) => {
    void queryClient.invalidateQueries({ queryKey: channelMembersKey(channelId) });
  });
  socket.on('user:updated', (user) => {
    queryClient.setQueriesData<MessagesData>({ queryKey: ['messages'] }, (data) =>
      updateAuthor(data, user),
    );
    queryClient.setQueriesData<RepliesData>({ queryKey: ['replies'] }, (data) =>
      updateReplyAuthor(data, user),
    );
    void queryClient.invalidateQueries({ queryKey: ['workspaces'] });
    void queryClient.invalidateQueries({ queryKey: ['channel-members'] });
    void queryClient.invalidateQueries({ queryKey: ME_QUERY_KEY });
  });
}

/**
 * 接続(初回・再接続)のあとの取り直し(設計書 §6.5)。WebSocket は、接続の前・切断中のイベントを保証しないため、REST で取り直して置き換える。
 * (1) ワークスペース・チャンネルの一覧(2) 表示中のチャンネルの最新の 50 件(古いページは捨てる)
 */
export function resyncAfterReconnect(queryClient: QueryClient) {
  void queryClient.invalidateQueries({ queryKey: ['workspaces'] });
  void queryClient.invalidateQueries({ queryKey: ['channels'] });
  void queryClient.invalidateQueries({ queryKey: ['threads'] });
  void queryClient.invalidateQueries({ queryKey: ['channel-members'] });
  queryClient.setQueriesData<MessagesData>({ queryKey: ['messages'] }, keepFirstPage);
  void queryClient.invalidateQueries({ queryKey: ['messages'] });
  // 開いているスレッドのパネルは、返信を先頭から取り直す(設計書 §6.5)
  void queryClient.invalidateQueries({ queryKey: ['replies'] });
}

/**
 * ログイン中の間、WebSocket をつなぐ(ログイン済みの画面の中で使う)。
 * - 同じオリジンの /socket.io へ、websocket だけでつなぐ(Cookie が送られる)
 * - 自動の再接続の間隔は、指数的に伸ばし、最大 30 秒(設計書 §6.5)
 */
export function RealtimeProvider({ children }: { children: ReactNode }) {
  const queryClient = useQueryClient();
  // navigate は、画面を移るたびに、別の関数になる(BrowserRouter)。effect の依存に入れると、移動のたびに、
  // WebSocket をつなぎ直して、その間のイベントを失う。そのため、参照に入れて、最新のものを使う
  const navigate = useNavigate();
  const navigateRef = useRef(navigate);
  navigateRef.current = navigate;
  const [status, setStatus] = useState<ConnectionStatus>('connecting');
  const [notice, setNotice] = useState<string | null>(null);
  // イベントの処理は、つなぎ直さずに、最新の画面の位置を見たいので、参照に入れておく
  const location = useLocation();
  const pathname = useRef(location.pathname);
  pathname.current = location.pathname;

  useEffect(() => {
    const socket: Socket<ServerToClientEvents> = io({
      transports: ['websocket'],
      reconnectionDelayMax: 30_000,
    });
    let timer: ReturnType<typeof setTimeout> | undefined;

    applyServerEvents(socket, queryClient, {
      onWorkspaceRemoved: (workspaceId, name) => {
        setNotice(
          name
            ? `ワークスペース「${name}」から、外されました。`
            : 'ワークスペースから、外されました。',
        );
        const to = pathAfterWorkspaceRemoved(pathname.current, workspaceId);
        if (to) void navigateRef.current(to, { replace: true });
      },
      onMention: ({ messageId, channelId, workspaceId }) => {
        // ブラウザの通知(許可されていて、いま、そのチャンネルの最新を見ていないとき。本文は出さない。FR-402)
        if (
          !shouldNotifyMention({
            permission: permissionState(),
            viewingChannelLatest: isViewingChannelLatest(channelId),
          })
        ) {
          return;
        }
        const channel = queryClient
          .getQueryData<ChannelResponse[]>(channelsKey(workspaceId))
          ?.find((c) => c.id === channelId);
        showMentionNotification({
          api: browserNotification(),
          channel,
          messageId,
          onOpen: () => {
            window.focus();
            void navigateRef.current(`/w/${workspaceId}/c/${channelId}`);
          },
        });
      },
      onChannelDeleted: (channelId, workspaceId, name) => {
        const to = pathAfterChannelDeleted(pathname.current, workspaceId, channelId);
        // 開いていたチャンネルが、削除されたときだけ、案内を出す(ほかのチャンネルの削除は、サイドバーから消えるだけ)
        if (to) {
          setNotice(
            name ? `チャンネル「${name}」は、削除されました。` : 'チャンネルは、削除されました。',
          );
          void navigateRef.current(to, { replace: true });
        }
      },
    });

    socket.on('connect', () => {
      setStatus('connected');
      // 接続のたびに、REST で取り直す。再接続では、切断中の変化を取りこぼす。初回の接続でも、画面を開いて REST で取ってから、
      // 接続が確立するまでの間(接続は、REST より遅い。Firefox などで、特に)に起きた変化を、取りこぼすため
      resyncAfterReconnect(queryClient);
    });

    socket.on('disconnect', (reason) => {
      setStatus('disconnected');
      // サーバーが切った場合(ログアウト・上限の超過など)は、自動では再接続されない。
      // セッションが無効なら、ログイン画面へ移し、有効なら、少し待ってつなぎ直す
      if (reason === 'io server disconnect') {
        void queryClient.invalidateQueries({ queryKey: ME_QUERY_KEY });
        timer = setTimeout(() => socket.connect(), RECONNECT_AFTER_SERVER_DISCONNECT_MS);
      }
    });

    socket.on('connect_error', (error) => {
      setStatus('disconnected');
      // セッションが無効になっていたら、ログインの状態を確かめ直す(ログイン画面へ移る)
      if (error.message === 'unauthorized') {
        void queryClient.invalidateQueries({ queryKey: ME_QUERY_KEY });
      }
    });

    return () => {
      if (timer) clearTimeout(timer);
      socket.disconnect();
    };
  }, [queryClient]);

  return (
    <ConnectionContext.Provider value={status}>
      <NoticeContext.Provider value={{ notice, dismiss: () => setNotice(null) }}>
        {children}
      </NoticeContext.Provider>
    </ConnectionContext.Provider>
  );
}
