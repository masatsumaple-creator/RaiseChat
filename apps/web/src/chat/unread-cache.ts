import type { ChannelResponse, ThreadSummary, WorkspaceSummaryResponse } from '@raisechat/shared';

/**
 * 未読数・メンション数の管理(FR-401、402。設計書 §6.4)。REST の初期値(チャンネル一覧・スレッド一覧)に、
 * 受信したイベントを足して、キャッシュを更新する。どれも、変化がなければ、同じ配列を返す。
 */

/** チャンネル・DM の、未読数と、メンション数を、サーバーの値で置き換える(read:updated・既読の応答。冪等) */
export function setChannelCounts(
  list: ChannelResponse[] | undefined,
  channelId: string,
  counts: { unreadCount?: number; mentionCount: number },
): ChannelResponse[] | undefined {
  if (!list) return list;
  const index = list.findIndex((c) => c.id === channelId);
  if (index < 0) return list;
  const current = list[index]!;
  const unreadCount = counts.unreadCount ?? current.unreadCount;
  if (current.unreadCount === unreadCount && current.mentionCount === counts.mentionCount) {
    return list;
  }
  return list.map((c, i) =>
    i === index ? { ...c, unreadCount, mentionCount: counts.mentionCount } : c,
  );
}

/** 他の人の新しいメッセージ(message:created)で、未読数に 1 を足す。一覧にないチャンネルは、何もしない */
export function addChannelUnread(
  list: ChannelResponse[] | undefined,
  channelId: string,
): ChannelResponse[] | undefined {
  if (!list) return list;
  const index = list.findIndex((c) => c.id === channelId);
  if (index < 0) return list;
  return list.map((c, i) => (i === index ? { ...c, unreadCount: c.unreadCount + 1 } : c));
}

/** 自分宛のメンション(mention:created)で、メンション数に 1 を足す */
export function addChannelMention(
  list: ChannelResponse[] | undefined,
  channelId: string,
): ChannelResponse[] | undefined {
  if (!list) return list;
  const index = list.findIndex((c) => c.id === channelId);
  if (index < 0) return list;
  return list.map((c, i) => (i === index ? { ...c, mentionCount: c.mentionCount + 1 } : c));
}

/** スレッドの未読の返信の数を、サーバーの値で置き換える(read:updated・既読の応答。冪等) */
export function setThreadUnread(
  threads: ThreadSummary[] | undefined,
  rootId: number,
  unreadCount: number,
): ThreadSummary[] | undefined {
  if (!threads) return threads;
  const index = threads.findIndex((t) => t.rootId === rootId);
  if (index < 0 || threads[index]!.unreadCount === unreadCount) return threads;
  return threads.map((t, i) => (i === index ? { ...t, unreadCount } : t));
}

/**
 * スレッドの新しい返信(thread:reply-created)を、スレッドの一覧に反映する。
 * 一覧にあるスレッド: 返信数・最新の返信の ID を更新し、他の人の返信なら、未読に 1 を足す(同じ返信は、重ねて足さない)。
 * 一覧にないスレッド: 自分が参加者になったかは、ここでは分からない(親の投稿者は、最初の返信で参加者になる)ので、
 * found が false で、呼び出し側が、一覧を取り直す。
 */
export function applyThreadReply(
  threads: ThreadSummary[] | undefined,
  reply: { id: number; parentId: number | null; authorId: string },
  replyCount: number,
  meId: string | undefined,
  countAsUnread: boolean,
): { threads: ThreadSummary[] | undefined; found: boolean } {
  if (!threads || reply.parentId === null) return { threads, found: false };
  const index = threads.findIndex((t) => t.rootId === reply.parentId);
  if (index < 0) return { threads, found: false };
  const current = threads[index]!;
  // すでに反映した返信(最新の ID 以下)は、重ねない(投稿の応答と、イベントの両方で届く場合など)
  if (current.lastReplyId !== null && reply.id <= current.lastReplyId) {
    return { threads, found: true };
  }
  const unreadCount =
    countAsUnread && reply.authorId !== meId ? current.unreadCount + 1 : current.unreadCount;
  const next = { ...current, replyCount, lastReplyId: reply.id, unreadCount };
  // 最新の返信が新しい順に、先頭へ移す
  return { threads: [next, ...threads.filter((_, i) => i !== index)], found: true };
}

/** チャンネル・DM の、ミュートの状態を置き換える(channel:muted・切り替えの応答。冪等) */
export function setChannelMuted(
  list: ChannelResponse[] | undefined,
  channelId: string,
  muted: boolean,
): ChannelResponse[] | undefined {
  if (!list) return list;
  const index = list.findIndex((c) => c.id === channelId);
  if (index < 0 || list[index]!.muted === muted) return list;
  return list.map((c, i) => (i === index ? { ...c, muted } : c));
}

/** そのチャンネルが、ミュート中か(一覧にないときは、ミュートでないとみなす) */
export function isChannelMuted(list: ChannelResponse[] | undefined, channelId: string): boolean {
  return list?.find((c) => c.id === channelId)?.muted ?? false;
}

/** 未読のスレッドの返信の合計(「スレッド」の項目のバッジ)。ミュート中のチャンネルのスレッドは、含めない(FR-403) */
export function totalThreadUnread(threads: ThreadSummary[] | undefined): number {
  return (threads ?? []).reduce((n, t) => (t.channelMuted ? n : n + t.unreadCount), 0);
}

/** 表示用: 99 を超えたら 99+(FR-401。設計書 §12 の決めること(3)) */
export function badgeText(count: number): string {
  return count > 99 ? '99+' : String(count);
}

/**
 * ワークスペースの一覧(GET /workspaces。横断のバッジ。FR-207)への、イベントの反映。
 * 変化がなければ、同じ配列を返す。
 */

/** 自分宛のメンション(mention:created)で、そのワークスペースのメンション数に 1 を足す */
export function addWorkspaceMention(
  list: WorkspaceSummaryResponse[] | undefined,
  workspaceId: string,
): WorkspaceSummaryResponse[] | undefined {
  if (!list) return list;
  const index = list.findIndex((w) => w.id === workspaceId);
  if (index < 0) return list;
  return list.map((w, i) => (i === index ? { ...w, mentionCount: w.mentionCount + 1 } : w));
}

/** 他の人の新しいメッセージで、そのワークスペースを、未読ありにする(ドット) */
export function markWorkspaceUnread(
  list: WorkspaceSummaryResponse[] | undefined,
  workspaceId: string,
): WorkspaceSummaryResponse[] | undefined {
  if (!list) return list;
  const index = list.findIndex((w) => w.id === workspaceId);
  if (index < 0 || list[index]!.hasUnread) return list;
  return list.map((w, i) => (i === index ? { ...w, hasUnread: true } : w));
}
