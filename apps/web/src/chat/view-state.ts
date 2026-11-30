/**
 * いま、画面で、どこを「最新まで見ている」か(FR-401。設計書 §12 の決めること(1))。
 * 画面の部品が、最新のメッセージまで見える状態かを書き込み、イベントの処理が、読んで、
 * 「いま見ているものは、未読に足さない」と判断する(読み取り側は、タブが見えているかも合わせて確かめる)。
 */
const channelsAtLatest = new Set<string>();
let openThread: number | null = null;

/** タブが見えているか(見えていなければ、何も見ていない) */
const tabVisible = () => typeof document === 'undefined' || document.visibilityState === 'visible';

/** チャンネルの一覧が、最新のメッセージまで見える状態か、を書き込む */
export function setChannelAtLatest(channelId: string, atLatest: boolean): void {
  if (atLatest) channelsAtLatest.add(channelId);
  else channelsAtLatest.delete(channelId);
}

/** スレッドのパネルが、いま開いているスレッド(閉じたら null) */
export function setOpenThread(rootId: number | null): void {
  openThread = rootId;
}

/** そのチャンネルの最新を、いま見ているか(タブが見えていて、最新まで表示されている) */
export function isViewingChannelLatest(channelId: string): boolean {
  return channelsAtLatest.has(channelId) && tabVisible();
}

/** そのスレッドのパネルを、いま見ているか(開いていて、タブが見えている) */
export function isViewingThread(rootId: number): boolean {
  return openThread === rootId && tabVisible();
}

/** テスト用: 状態を空にする */
export function resetViewState(): void {
  channelsAtLatest.clear();
  openThread = null;
}
