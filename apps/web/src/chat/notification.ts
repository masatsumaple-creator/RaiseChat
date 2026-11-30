import type { ChannelResponse } from '@raisechat/shared';

/**
 * ブラウザの通知(Notification API。FR-402。設計書 §12 の決めること(4))。
 * 対象は、自分宛のメンションだけ。許可は、ユーザーの操作で求める。許可されていなければ、何もしない。
 * 通知には、本文を出さない(「メンションされました」と、チャンネル名だけ)。
 */

/** Notification のうち、使う部分だけ(テストで、差し替えられるように) */
export interface NotificationApi {
  new (
    title: string,
    options?: { body?: string; tag?: string },
  ): {
    onclick: (() => void) | null;
    close(): void;
  };
  readonly permission: NotificationPermission;
  requestPermission(): Promise<NotificationPermission>;
}

/** このブラウザの Notification(なければ undefined) */
export function browserNotification(): NotificationApi | undefined {
  return typeof window !== 'undefined' && 'Notification' in window
    ? (window.Notification as unknown as NotificationApi)
    : undefined;
}

/** 通知の許可の状態。未対応のブラウザは 'unsupported' */
export function permissionState(
  api: NotificationApi | undefined = browserNotification(),
): NotificationPermission | 'unsupported' {
  return api ? api.permission : 'unsupported';
}

/**
 * 通知を出すか(許可されていて、いま、そのチャンネルの最新を見ていない)。
 * 見ているとき(タブが見えていて、最新まで表示されている)は、画面に、すでに出ているので、通知しない。
 */
export function shouldNotifyMention(context: {
  permission: NotificationPermission | 'unsupported';
  viewingChannelLatest: boolean;
}): boolean {
  return context.permission === 'granted' && !context.viewingChannelLatest;
}

/** チャンネルの表示(DM は、相手の名前。プライベートは、鍵つき) */
function channelText(channel: ChannelResponse): string {
  if (channel.type === 'dm') return `@ ${channel.peer?.displayName ?? ''}`;
  return `${channel.type === 'private' ? '🔒' : '#'} ${channel.name ?? ''}`;
}

/** 通知の文面。本文は含めない。チャンネルが分からなければ、チャンネル名は付けない */
export function mentionNotificationText(channel: ChannelResponse | undefined): {
  title: string;
  body: string;
} {
  return {
    title: 'メンションされました',
    body: channel ? channelText(channel) : '',
  };
}

/**
 * メンションの通知を出す。押すと、onOpen を呼ぶ(そのチャンネルを開く)。
 * 同じメッセージの通知は、重ねない(tag)。通知を出せなかったら(ブラウザの制限など)、何もしない。
 * 出したら true。
 */
export function showMentionNotification(options: {
  api: NotificationApi | undefined;
  channel: ChannelResponse | undefined;
  messageId: number;
  onOpen: () => void;
}): boolean {
  const { api, channel, messageId, onOpen } = options;
  if (!api) return false;
  const { title, body } = mentionNotificationText(channel);
  try {
    const notification = new api(title, { body, tag: `mention-${messageId}` });
    notification.onclick = () => {
      onOpen();
      notification.close();
    };
    return true;
  } catch {
    return false;
  }
}
