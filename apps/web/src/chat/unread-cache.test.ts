import type { ChannelResponse, ThreadSummary, WorkspaceSummaryResponse } from '@raisechat/shared';
import { describe, expect, it } from 'vitest';
import {
  addChannelMention,
  addChannelUnread,
  addWorkspaceMention,
  applyThreadReply,
  markWorkspaceUnread,
  badgeText,
  setChannelCounts,
  setChannelMuted,
  isChannelMuted,
  setThreadUnread,
  totalThreadUnread,
} from './unread-cache';

const channel = (id: string, unreadCount = 0, mentionCount = 0): ChannelResponse => ({
  id,
  workspaceId: 'ws1',
  type: 'public',
  name: id,
  isDefault: false,
  createdBy: null,
  peer: null,
  unreadCount,
  mentionCount,
  muted: false,
});

const thread = (
  rootId: number,
  unreadCount = 0,
  lastReplyId: number | null = 10,
): ThreadSummary => ({
  rootId,
  channelId: 'c1',
  channelType: 'public',
  channelName: 'c1',
  peerName: null,
  rootBody: '親',
  rootAuthor: null,
  replyCount: 1,
  unreadCount,
  lastReplyId,
  channelMuted: false,
});

describe('チャンネルの未読数・メンション数(FR-401、402)', () => {
  it('未読に 1 を足す。ほかのチャンネルは、変えない。一覧にないチャンネル・一覧がないときは、何もしない', () => {
    const list = [channel('a', 2), channel('b', 0)];
    const next = addChannelUnread(list, 'a')!;
    expect(next.map((c) => c.unreadCount)).toEqual([3, 0]);
    expect(next[1]).toBe(list[1]);
    expect(addChannelUnread(list, 'zzz')).toBe(list);
    expect(addChannelUnread(undefined, 'a')).toBeUndefined();
  });

  it('メンション数に 1 を足す(未読数は、変えない)', () => {
    const next = addChannelMention([channel('a', 2, 1)], 'a')!;
    expect(next[0]).toMatchObject({ unreadCount: 2, mentionCount: 2 });
    expect(addChannelMention([channel('a')], 'zzz')).toEqual([channel('a')]);
  });

  it('サーバーの値で置き換える(冪等。同じ値なら、同じ配列を返す)。メンション数だけの置き換えは、未読数を残す', () => {
    const list = [channel('a', 5, 3), channel('b', 1, 1)];
    const once = setChannelCounts(list, 'a', { unreadCount: 0, mentionCount: 0 })!;
    expect(once.map((c) => [c.unreadCount, c.mentionCount])).toEqual([
      [0, 0],
      [1, 1],
    ]);
    // もう一度、同じ値: 同じ配列
    expect(setChannelCounts(once, 'a', { unreadCount: 0, mentionCount: 0 })).toBe(once);
    // メンション数だけ(スレッドの既読): 未読数は、そのまま
    const mentionOnly = setChannelCounts(list, 'a', { mentionCount: 0 })!;
    expect(mentionOnly[0]).toMatchObject({ unreadCount: 5, mentionCount: 0 });
    expect(setChannelCounts(list, 'zzz', { mentionCount: 0 })).toBe(list);
  });

  it('足してから、既読の応答で置き換えると、最終的に、サーバーの値になる(順序が前後しても、矛盾しない)', () => {
    let list: ChannelResponse[] | undefined = [channel('a', 0)];
    list = addChannelUnread(list, 'a');
    list = addChannelUnread(list, 'a');
    list = setChannelCounts(list, 'a', { unreadCount: 0, mentionCount: 0 });
    expect(list![0]!.unreadCount).toBe(0);
  });
});

describe('スレッドの未読(FR-401)', () => {
  const reply = (id: number, authorId = 'u9') => ({ id, parentId: 1, authorId });

  it('一覧にあるスレッドの、他の人の返信: 未読と返信数を更新し、最新の返信が新しい順に、先頭へ移す', () => {
    const list = [thread(2, 0, 5), thread(1, 1, 10)];
    const { threads, found } = applyThreadReply(list, reply(11), 2, 'me', true);
    expect(found).toBe(true);
    expect(threads!.map((t) => t.rootId)).toEqual([1, 2]);
    expect(threads![0]).toMatchObject({ unreadCount: 2, replyCount: 2, lastReplyId: 11 });
  });

  it('自分の返信: 未読に足さない。いま、そのスレッドを見ている(countAsUnread が false)ときも、足さない', () => {
    const list = [thread(1, 0, 10)];
    expect(applyThreadReply(list, reply(11, 'me'), 2, 'me', true).threads![0]!.unreadCount).toBe(0);
    expect(applyThreadReply(list, reply(11), 2, 'me', false).threads![0]!.unreadCount).toBe(0);
    // どちらも、返信数と最新の ID は、更新される
    expect(applyThreadReply(list, reply(11), 2, 'me', false).threads![0]).toMatchObject({
      replyCount: 2,
      lastReplyId: 11,
    });
  });

  it('同じ返信が、重ねて届いても、二重に足さない(冪等)', () => {
    const list = [thread(1, 0, 10)];
    const once = applyThreadReply(list, reply(11), 2, 'me', true).threads;
    const twice = applyThreadReply(once, reply(11), 2, 'me', true).threads;
    expect(twice).toBe(once);
    expect(twice![0]!.unreadCount).toBe(1);
  });

  it('一覧にないスレッド・一覧がないとき・親がない(トップレベル)ときは、found が false で、何も変えない', () => {
    const list = [thread(2)];
    expect(applyThreadReply(list, reply(11), 1, 'me', true)).toEqual({
      threads: list,
      found: false,
    });
    expect(applyThreadReply(undefined, reply(11), 1, 'me', true)).toEqual({
      threads: undefined,
      found: false,
    });
    expect(
      applyThreadReply(list, { id: 11, parentId: null, authorId: 'u9' }, 1, 'me', true).found,
    ).toBe(false);
  });

  it('既読の応答で、そのスレッドの未読を置き換える(冪等)。合計は、全スレッドの未読の和', () => {
    const list = [thread(1, 3), thread(2, 2)];
    const next = setThreadUnread(list, 1, 0)!;
    expect(next.map((t) => t.unreadCount)).toEqual([0, 2]);
    expect(setThreadUnread(next, 1, 0)).toBe(next);
    expect(setThreadUnread(list, 99, 0)).toBe(list);
    expect(totalThreadUnread(list)).toBe(5);
    expect(totalThreadUnread(undefined)).toBe(0);
  });
});

describe('badgeText(99 を超えたら 99+)', () => {
  it('99 までは、そのまま。100 以上は 99+', () => {
    expect(badgeText(1)).toBe('1');
    expect(badgeText(99)).toBe('99');
    expect(badgeText(100)).toBe('99+');
    expect(badgeText(12345)).toBe('99+');
  });
});

describe('ワークスペースの一覧(横断のバッジ。FR-207)', () => {
  const ws = (id: string, mentionCount = 0, hasUnread = false): WorkspaceSummaryResponse => ({
    id,
    name: id,
    role: 'member',
    mentionCount,
    hasUnread,
  });

  it('メンションで、そのワークスペースのメンション数に 1 を足す。ほかは、変えない。一覧にない・一覧がないときは、何もしない', () => {
    const list = [ws('a', 1), ws('b', 0)];
    const next = addWorkspaceMention(list, 'a')!;
    expect(next.map((w) => w.mentionCount)).toEqual([2, 0]);
    expect(next[1]).toBe(list[1]);
    expect(addWorkspaceMention(list, 'zzz')).toBe(list);
    expect(addWorkspaceMention(undefined, 'a')).toBeUndefined();
  });

  it('他の人のメッセージで、そのワークスペースを、未読ありにする(すでに未読ありなら、同じ配列)', () => {
    const list = [ws('a'), ws('b', 0, true)];
    const next = markWorkspaceUnread(list, 'a')!;
    expect(next.map((w) => w.hasUnread)).toEqual([true, true]);
    expect(markWorkspaceUnread(next, 'a')).toBe(next);
    expect(markWorkspaceUnread(list, 'b')).toBe(list);
    expect(markWorkspaceUnread(list, 'zzz')).toBe(list);
    expect(markWorkspaceUnread(undefined, 'a')).toBeUndefined();
  });
});

describe('ミュート(FR-403)', () => {
  it('ミュートの状態を置き換える(冪等)。ほかのチャンネルは変えない。一覧にない・一覧がないときは何もしない', () => {
    const list = [channel('a'), channel('b')];
    const next = setChannelMuted(list, 'a', true)!;
    expect(next.map((c) => c.muted)).toEqual([true, false]);
    expect(next[1]).toBe(list[1]);
    expect(setChannelMuted(next, 'a', true)).toBe(next);
    expect(setChannelMuted(list, 'zzz', true)).toBe(list);
    expect(setChannelMuted(undefined, 'a', true)).toBeUndefined();
  });

  it('isChannelMuted: ミュート中なら true。一覧にない・一覧がないときは false', () => {
    const list = [{ ...channel('a'), muted: true }, channel('b')];
    expect(isChannelMuted(list, 'a')).toBe(true);
    expect(isChannelMuted(list, 'b')).toBe(false);
    expect(isChannelMuted(list, 'zzz')).toBe(false);
    expect(isChannelMuted(undefined, 'a')).toBe(false);
  });

  it('「スレッド」のバッジの合計は、ミュート中のチャンネルのスレッドを含めない', () => {
    const muted = { ...thread(2, 4), channelMuted: true };
    expect(totalThreadUnread([thread(1, 3), muted, thread(3, 2)])).toBe(5);
    expect(totalThreadUnread([muted])).toBe(0);
    expect(totalThreadUnread(undefined)).toBe(0);
  });
});
