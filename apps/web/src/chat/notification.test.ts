import type { ChannelResponse } from '@raisechat/shared';
import { describe, expect, it, vi } from 'vitest';
import {
  mentionNotificationText,
  permissionState,
  shouldNotifyMention,
  showMentionNotification,
  type NotificationApi,
} from './notification';

const channel = (extra: Partial<ChannelResponse> = {}): ChannelResponse => ({
  id: 'c1',
  workspaceId: 'ws1',
  type: 'public',
  name: 'general',
  isDefault: false,
  createdBy: null,
  peer: null,
  unreadCount: 0,
  mentionCount: 0,
  muted: false,
  ...extra,
});

/** Notification の代わり。作られた通知を、記録する */
function fakeApi(permission: NotificationPermission = 'granted') {
  const created: Array<{
    title: string;
    options?: { body?: string; tag?: string };
    onclick: (() => void) | null;
    close: ReturnType<typeof vi.fn>;
  }> = [];
  class FakeNotification {
    static permission = permission;
    static requestPermission = vi.fn(async () => permission);
    onclick: (() => void) | null = null;
    close = vi.fn();
    constructor(
      readonly title: string,
      readonly options?: { body?: string; tag?: string },
    ) {
      created.push(this);
    }
  }
  return { api: FakeNotification as unknown as NotificationApi, created };
}

describe('shouldNotifyMention(通知を出すか。FR-402)', () => {
  it('許可されていて、いま、そのチャンネルの最新を見ていないときだけ、出す', () => {
    expect(shouldNotifyMention({ permission: 'granted', viewingChannelLatest: false })).toBe(true);
  });

  it('見ているとき(タブが見えていて、最新まで表示されている)は、出さない', () => {
    expect(shouldNotifyMention({ permission: 'granted', viewingChannelLatest: true })).toBe(false);
  });

  it('許可されていない(未決定・拒否・未対応のブラウザ)ときは、見ていなくても、出さない', () => {
    for (const permission of ['default', 'denied', 'unsupported'] as const) {
      expect(shouldNotifyMention({ permission, viewingChannelLatest: false }), permission).toBe(
        false,
      );
    }
  });
});

describe('permissionState', () => {
  it('Notification があれば、その許可の状態。なければ unsupported', () => {
    expect(permissionState(fakeApi('denied').api)).toBe('denied');
    expect(permissionState(fakeApi('granted').api)).toBe('granted');
    expect(permissionState(undefined)).toBe('unsupported');
  });
});

describe('mentionNotificationText(文面。本文は出さない)', () => {
  it('「メンションされました」と、チャンネル名(パブリック・プライベート・DM の相手)', () => {
    expect(mentionNotificationText(channel())).toEqual({
      title: 'メンションされました',
      body: '# general',
    });
    expect(mentionNotificationText(channel({ type: 'private', name: 'ひみつ' })).body).toBe(
      '🔒 ひみつ',
    );
    expect(
      mentionNotificationText(
        channel({
          type: 'dm',
          name: null,
          peer: { id: 'u2', username: 'hanako', displayName: '花子', avatarUrl: null },
        }),
      ).body,
    ).toBe('@ 花子');
  });

  it('チャンネルが分からなければ、チャンネル名は付けない', () => {
    expect(mentionNotificationText(undefined)).toEqual({ title: 'メンションされました', body: '' });
  });
});

describe('showMentionNotification(通知の表示)', () => {
  it('タイトル・チャンネル名・tag(同じメッセージは重ねない)で、通知を作る。メッセージの本文は、渡さない', () => {
    const { api, created } = fakeApi();
    const shown = showMentionNotification({
      api,
      channel: channel(),
      messageId: 42,
      onOpen: () => undefined,
    });
    expect(shown).toBe(true);
    expect(created).toHaveLength(1);
    expect(created[0]).toMatchObject({
      title: 'メンションされました',
      options: { body: '# general', tag: 'mention-42' },
    });
  });

  it('通知を押すと、onOpen(そのチャンネルを開く)を呼び、通知を閉じる', () => {
    const { api, created } = fakeApi();
    const onOpen = vi.fn();
    showMentionNotification({ api, channel: channel(), messageId: 1, onOpen });
    expect(onOpen).not.toHaveBeenCalled();
    created[0]!.onclick!();
    expect(onOpen).toHaveBeenCalledTimes(1);
    expect(created[0]!.close).toHaveBeenCalledTimes(1);
  });

  it('Notification がない(未対応)・作るのに失敗したときは、何もせず、false', () => {
    expect(
      showMentionNotification({
        api: undefined,
        channel: channel(),
        messageId: 1,
        onOpen: vi.fn(),
      }),
    ).toBe(false);
    class Broken {
      constructor() {
        throw new Error('通知を作れません');
      }
    }
    expect(
      showMentionNotification({
        api: Broken as unknown as NotificationApi,
        channel: channel(),
        messageId: 1,
        onOpen: vi.fn(),
      }),
    ).toBe(false);
  });
});
