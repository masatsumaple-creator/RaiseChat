import type { WorkspaceResponse } from '@raisechat/shared';
import { useQuery } from '@tanstack/react-query';
import { useEffect } from 'react';
import { Link, Outlet, useMatch, useOutletContext, useParams } from 'react-router-dom';
import { channelsKey, listChannels, listThreads, threadsKey } from '../api/channels';
import { ApiError } from '../api/client';
import { getWorkspace, useWorkspaces, workspaceKey } from '../api/workspaces';
import { clearLastWorkspace, getLastWorkspace, setLastWorkspace } from '../auth/last-workspace';
import { totalThreadUnread } from '../chat/unread-cache';
import { ChannelNav } from './ChannelNav';
import { SearchBox } from './SearchBox';
import { WorkspaceSwitcher } from './WorkspaceSwitcher';

/** 子の画面(メンバー一覧・招待の管理)が、いま開いているワークスペースを取り出す */
export function useCurrentWorkspace(): WorkspaceResponse {
  return useOutletContext<WorkspaceResponse>();
}

/** ワークスペースの共通部分: 左に切り替え、右に中身(/w/:wsId の子の画面) */
export function WorkspaceShell() {
  const { wsId } = useParams();
  const workspace = useQuery({
    queryKey: workspaceKey(wsId ?? ''),
    queryFn: ({ signal }) => getWorkspace(wsId!, signal),
    enabled: wsId !== undefined,
    retry: false,
  });
  const workspaces = useWorkspaces();
  const currentChannelId = useMatch('/w/:wsId/c/:chId')?.params.chId;
  const channels = useQuery({
    queryKey: channelsKey(wsId ?? ''),
    queryFn: ({ signal }) => listChannels(wsId!, signal),
    // ワークスペースを使える(所属している)と分かってから取る
    enabled: wsId !== undefined && workspace.isSuccess,
    retry: false,
  });

  // サイドバーの「スレッド」の項目の、未読の数(FR-401)
  const threads = useQuery({
    queryKey: threadsKey(wsId ?? ''),
    queryFn: ({ signal }) => listThreads(wsId!, signal),
    enabled: wsId !== undefined && workspace.isSuccess,
    retry: false,
  });

  useEffect(() => {
    if (!wsId) return;
    if (workspace.isSuccess) setLastWorkspace(wsId);
    // 見つからない・利用できない(キックされた、など)ワークスペースは、次回から開かない
    if (workspace.error instanceof ApiError && [403, 404].includes(workspace.error.status)) {
      if (getLastWorkspace() === wsId) clearLastWorkspace();
    }
  }, [wsId, workspace.isSuccess, workspace.error]);

  const unavailable =
    workspace.error instanceof ApiError &&
    (workspace.error.status === 404 || workspace.error.status === 403);

  return (
    <div className="workspace-layout">
      <aside>
        {workspaces.data ? (
          <WorkspaceSwitcher workspaces={workspaces.data} currentId={wsId} />
        ) : null}
        {workspace.data && channels.data ? (
          <ChannelNav
            workspace={workspace.data}
            channels={channels.data}
            currentChannelId={currentChannelId}
            threadUnreadCount={totalThreadUnread(threads.data)}
          />
        ) : null}
      </aside>
      <section>
        {workspace.isPending ? (
          <p role="status">読み込み中…</p>
        ) : workspace.isError ? (
          <div role="alert">
            {unavailable ? (
              <p>このワークスペースは、利用できません。</p>
            ) : (
              <>
                <p>ワークスペースを取得できません。</p>
                <button type="button" onClick={() => void workspace.refetch()}>
                  再試行
                </button>
              </>
            )}
            <Link to="/">ホームへ</Link>
          </div>
        ) : (
          <>
            <h1>{workspace.data.name}</h1>
            <SearchBox workspaceId={workspace.data.id} />
            <Outlet context={workspace.data} />
          </>
        )}
      </section>
    </div>
  );
}
