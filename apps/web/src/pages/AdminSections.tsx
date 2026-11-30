import { useQuery, useQueryClient } from '@tanstack/react-query';
import { adminChannelsKey, channelsKey, deleteChannel, listAdminChannels } from '../api/channels';
import { errorMessage } from '../api/client';
import { kickedKey, listKicked, membersKey, unkickMember } from '../api/workspaces';
import { ConfirmAction } from './ConfirmAction';

/** キック済みの一覧と、解除の操作(FR-304。オーナーだけ)。解除しただけでは参加せず、新しい招待リンクで再参加する */
export function KickedSection({ workspaceId }: { workspaceId: string }) {
  const queryClient = useQueryClient();
  const kicked = useQuery({
    queryKey: kickedKey(workspaceId),
    queryFn: ({ signal }) => listKicked(workspaceId, signal),
    retry: false,
  });

  async function unkick(userId: string) {
    await unkickMember(workspaceId, userId);
    await queryClient.invalidateQueries({ queryKey: kickedKey(workspaceId) });
  }

  return (
    <section aria-label="キック済みのユーザー">
      <h3>キック済みのユーザー</h3>
      {kicked.isPending && <p role="status">読み込み中…</p>}
      {kicked.isError && <p role="alert">{errorMessage(kicked.error)}</p>}
      {kicked.data && kicked.data.length === 0 && <p>キック済みのユーザーは、いません。</p>}
      {kicked.data && kicked.data.length > 0 && (
        <ul aria-label="キック済み">
          {kicked.data.map((u) => (
            <li key={u.id}>
              {u.displayName}(@{u.username}){' '}
              <ConfirmAction
                label="キックを解除"
                message={`${u.displayName} のキックを解除しますか?(解除しただけでは、参加しません。新しい招待リンクで、再参加できます)`}
                confirmLabel="解除する"
                onConfirm={() => unkick(u.id)}
              />
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

/**
 * チャンネルの管理一覧と、削除の操作(FR-204、303。オーナーだけ)。プライベートは、名前だけ(内容は見えない)。
 * 既定チャンネル(general)は、削除できないので、操作を出さない。
 */
export function ChannelAdminSection({ workspaceId }: { workspaceId: string }) {
  const queryClient = useQueryClient();
  const channels = useQuery({
    queryKey: adminChannelsKey(workspaceId),
    queryFn: ({ signal }) => listAdminChannels(workspaceId, signal),
    retry: false,
  });

  async function remove(channelId: string) {
    await deleteChannel(channelId);
    await queryClient.invalidateQueries({ queryKey: channelsKey(workspaceId) });
    await queryClient.invalidateQueries({ queryKey: adminChannelsKey(workspaceId) });
  }

  return (
    <section aria-label="チャンネルの管理">
      <h3>チャンネルの管理</h3>
      {channels.isPending && <p role="status">読み込み中…</p>}
      {channels.isError && <p role="alert">{errorMessage(channels.error)}</p>}
      {channels.data && (
        <ul aria-label="チャンネル">
          {channels.data.map((c) => (
            <li key={c.id}>
              {c.type === 'private' ? '🔒' : '#'} {c.name}
              {c.isDefault ? '(既定)' : ''}{' '}
              {!c.isDefault && (
                <ConfirmAction
                  label={`${c.name} を削除`}
                  message={`チャンネル「${c.name}」を削除しますか?(メッセージ・添付などが、すべて消え、元に戻せません)`}
                  confirmLabel="削除する"
                  onConfirm={() => remove(c.id)}
                />
              )}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

/** メンバーをキックした後に、一覧を取り直す(キック済みの一覧も) */
export async function refreshAfterKick(
  queryClient: ReturnType<typeof useQueryClient>,
  workspaceId: string,
) {
  await queryClient.invalidateQueries({ queryKey: membersKey(workspaceId) });
  await queryClient.invalidateQueries({ queryKey: kickedKey(workspaceId) });
}
