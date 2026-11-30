import { useQuery, useQueryClient } from '@tanstack/react-query';
import { errorMessage } from '../api/client';
import { useMe } from '../api/me';
import { kickMember, listMembers, membersKey } from '../api/workspaces';
import { ChannelAdminSection, KickedSection, refreshAfterKick } from './AdminSections';
import { ConfirmAction } from './ConfirmAction';
import { useCurrentWorkspace } from './WorkspaceShell';

/** メンバー一覧。オーナーには、キック・キック済みの解除・チャンネルの管理(削除)の操作も出す(FR-302、303、304) */
export function WorkspaceHome() {
  const workspace = useCurrentWorkspace();
  const { data: me } = useMe();
  const queryClient = useQueryClient();
  const isOwner = workspace.role === 'owner';
  const members = useQuery({
    queryKey: membersKey(workspace.id),
    queryFn: ({ signal }) => listMembers(workspace.id, signal),
    retry: false,
  });

  async function kick(userId: string) {
    await kickMember(workspace.id, userId);
    await refreshAfterKick(queryClient, workspace.id);
  }

  return (
    <main>
      <h2>メンバー</h2>
      {members.isPending && <p role="status">読み込み中…</p>}
      {members.isError && <p role="alert">{errorMessage(members.error)}</p>}
      {members.data && (
        <ul aria-label="メンバー">
          {members.data.map((m) => (
            <li key={m.id}>
              {m.avatarUrl && <img src={m.avatarUrl} alt="" width={24} height={24} />}
              {m.displayName}(@{m.username}){m.role === 'owner' ? ' オーナー' : ''}
              {m.statusText ? ` — ${m.statusText}` : ''}
              {/* オーナー自身(と、ほかのオーナー)には、キックの操作を出さない */}
              {isOwner && m.role !== 'owner' && m.id !== me?.id && (
                <>
                  {' '}
                  <ConfirmAction
                    label={`${m.displayName} をキック`}
                    message={`${m.displayName} をキックしますか?(このワークスペースから外れ、有効な招待リンクでも、再参加できなくなります)`}
                    confirmLabel="キックする"
                    onConfirm={() => kick(m.id)}
                  />
                </>
              )}
            </li>
          ))}
        </ul>
      )}
      {isOwner && <KickedSection workspaceId={workspace.id} />}
      {isOwner && <ChannelAdminSection workspaceId={workspace.id} />}
    </main>
  );
}
