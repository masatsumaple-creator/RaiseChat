import { expect, test, type Page } from '@playwright/test';
import {
  createWorkspace,
  issueInvitation,
  newPerson,
  register,
  registerFromForm,
  sendMessage,
  watchRealtimeConnected,
} from './helpers';

const channelNav = (page: Page) => page.getByRole('navigation', { name: 'チャンネル' });
const messagesOf = (page: Page) => page.getByRole('list', { name: 'メッセージ一覧' });
const randomLink = (page: Page) => channelNav(page).getByRole('link', { name: /# random/ });

test('ミュートした人のサイドバーには、投稿の未読が出ず、メンションは出る。解除すると未読が出る。リロードしても残り、相手には影響しない', async ({
  browser,
}) => {
  const suffix = Date.now().toString(36);
  const guestName = `mutg_${suffix}`;

  // --- 準備: オーナーがワークスペースと random を作り、ゲストが参加する ---
  const owner = await newPerson(browser);
  await register(owner, `muto_${suffix}`);
  await createWorkspace(owner, 'ミュートの部屋');
  await expect(owner.getByRole('heading', { name: '# general' })).toBeVisible();
  const invitePath = await issueInvitation(owner);
  const guest = await newPerson(browser);
  await guest.goto(invitePath);
  await guest.getByRole('link', { name: '新規登録' }).click();
  await registerFromForm(guest, guestName);
  await guest.getByRole('button', { name: '参加する' }).click();
  await expect(guest.getByRole('heading', { name: '# general' })).toBeVisible();

  await owner.getByRole('link', { name: 'チャンネルを作成' }).click();
  await owner.getByLabel('チャンネル名').fill('random');
  await owner.getByRole('button', { name: '作成' }).click();
  await expect(owner.getByRole('heading', { name: '# random' })).toBeVisible();
  await guest.getByRole('link', { name: 'チャンネルを探す' }).click();
  await guest
    .getByRole('list', { name: '参加できるチャンネル' })
    .getByRole('listitem')
    .filter({ hasText: 'random' })
    .getByRole('button', { name: '参加' })
    .click();
  await expect(guest.getByRole('heading', { name: '# random' })).toBeVisible();

  // --- ゲストが、random をミュートして、general へ移る(random は、見ていない状態) ---
  await guest.getByRole('button', { name: 'ミュートする' }).click();
  await expect(guest.getByRole('button', { name: 'ミュートを解除' })).toBeVisible();
  await expect(randomLink(guest).getByRole('img', { name: 'ミュート中' })).toBeVisible();
  await channelNav(guest).getByRole('link', { name: '# general' }).click();
  await expect(guest.getByRole('heading', { name: '# general' })).toBeVisible();

  // --- 通常の投稿: ゲストには、未読が出ない。オーナーの画面は、そのまま(影響しない) ---
  await sendMessage(owner, '通常の投稿');
  await expect(messagesOf(owner).getByText('通常の投稿')).toBeVisible();
  await sendMessage(owner, `@${guestName} 見てください`);
  await expect(messagesOf(owner).getByText('見てください')).toBeVisible();
  await expect(randomLink(guest).getByRole('img', { name: 'メンション 1 件' })).toBeVisible();
  await expect(randomLink(guest).getByRole('img', { name: /未読/ })).toHaveCount(0);
  await expect(randomLink(guest)).toHaveClass(/muted/);

  // --- リロードしても、ミュートは残り、サーバーの値で、同じ表示になる ---
  await guest.reload();
  await expect(randomLink(guest).getByRole('img', { name: 'ミュート中' })).toBeVisible();
  await expect(randomLink(guest).getByRole('img', { name: 'メンション 1 件' })).toBeVisible();
  await expect(randomLink(guest).getByRole('img', { name: /未読/ })).toHaveCount(0);

  // --- 相手(オーナー)には、影響しない: ミュートの印が出ず、ボタンは「ミュートする」のまま ---
  await expect(randomLink(owner).getByRole('img', { name: 'ミュート中' })).toHaveCount(0);
  await expect(owner.getByRole('button', { name: 'ミュートする' })).toBeVisible();

  // --- 解除すると、未読の数が出る(通常の投稿とメンションの 2 件) ---
  await randomLink(guest).click();
  await expect(guest.getByRole('heading', { name: '# random' })).toBeVisible();
  await expect(guest.getByText('通常の投稿')).toBeVisible();
  await channelNav(guest).getByRole('link', { name: '# general' }).click();
  await expect(guest.getByRole('heading', { name: '# general' })).toBeVisible();
  // いったん、見て既読にしたので、新しい投稿で、解除後の動きを見る
  await randomLink(guest).click();
  await guest.getByRole('button', { name: 'ミュートを解除' }).click();
  await expect(guest.getByRole('button', { name: 'ミュートする' })).toBeVisible();
  await channelNav(guest).getByRole('link', { name: '# general' }).click();
  await expect(guest.getByRole('heading', { name: '# general' })).toBeVisible();
  await sendMessage(owner, '解除後の投稿');
  await expect(messagesOf(owner).getByText('解除後の投稿')).toBeVisible();
  await expect(randomLink(guest).getByRole('img', { name: '未読 1 件' })).toBeVisible();
  await expect(randomLink(guest).getByRole('img', { name: 'ミュート中' })).toHaveCount(0);
});

test('別のタブで、ミュートすると、もう一方のタブにも、リロードなしで反映される', async ({
  browser,
}) => {
  const suffix = Date.now().toString(36);
  const owner = await newPerson(browser);
  await register(owner, `mutt_${suffix}`);
  await createWorkspace(owner, 'ミュートのタブ');
  await expect(owner.getByRole('heading', { name: '# general' })).toBeVisible();
  await owner.getByRole('link', { name: 'チャンネルを作成' }).click();
  await owner.getByLabel('チャンネル名').fill('random');
  await owner.getByRole('button', { name: '作成' }).click();
  await expect(owner.getByRole('heading', { name: '# random' })).toBeVisible();

  const second = await owner.context().newPage();
  const connected = watchRealtimeConnected(second);
  await second.goto(owner.url());
  await expect(second.getByRole('heading', { name: '# random' })).toBeVisible();
  await connected; // 接続の前に起きた変更は、届かない(Firefox は、接続が、やや遅い)

  await owner.getByRole('button', { name: 'ミュートする' }).click();
  await expect(second.getByRole('button', { name: 'ミュートを解除' })).toBeVisible();
  await expect(randomLink(second).getByRole('img', { name: 'ミュート中' })).toBeVisible();

  await second.getByRole('button', { name: 'ミュートを解除' }).click();
  await expect(owner.getByRole('button', { name: 'ミュートする' })).toBeVisible();
  await expect(randomLink(owner).getByRole('img', { name: 'ミュート中' })).toHaveCount(0);
});
