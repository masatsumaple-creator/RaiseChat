/**
 * キックされた(workspace:removed)とき、いま開いている画面が、そのワークスペースのものなら、ホームへ移す(FR-302)。
 * 別のワークスペース・ほかの画面にいるときは、移さない(null)。
 */
export function pathAfterWorkspaceRemoved(pathname: string, workspaceId: string): string | null {
  const base = `/w/${workspaceId}`;
  return pathname === base || pathname.startsWith(`${base}/`) ? '/' : null;
}

/**
 * チャンネルが削除された(channel:deleted)とき、そのチャンネルを開いているなら、ワークスペースの先頭へ移す(FR-303)。
 * ほかのチャンネル・ほかの画面にいるときは、移さない(null)。
 */
export function pathAfterChannelDeleted(
  pathname: string,
  workspaceId: string,
  channelId: string,
): string | null {
  const open = `/w/${workspaceId}/c/${channelId}`;
  return pathname === open ? `/w/${workspaceId}` : null;
}
