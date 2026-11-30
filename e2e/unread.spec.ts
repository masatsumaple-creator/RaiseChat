import { expect, test, type Page } from '@playwright/test';
import {
  createWorkspace,
  issueInvitation,
  newPerson,
  register,
  registerFromForm,
  sendMessage,
} from './helpers';

const channelNav = (page: Page) => page.getByRole('navigation', { name: 'チャンネル' });
const messagesOf = (page: Page) => page.getByRole('list', { name: 'メッセージ一覧' });

test('未読数・メンション・スレッドの未読が、二人の画面で、リロードなしに反映され、開くと消える', async ({
  browser,
}) => {
  const suffix = Date.now().toString(36);
  const guestName = `unrg_${suffix}`;

  // --- 準備: オーナーがワークスペースを作り、ゲストが参加する。2 つ目のチャンネル(random)に、二人とも参加する ---
  const owner = await newPerson(browser);
  await register(owner, `unro_${suffix}`);
  await createWorkspace(owner, '未読の部屋');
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
  // ゲストは、general に戻る(random は、見ていない状態にする)
  await channelNav(guest).getByRole('link', { name: '# general' }).click();
  await expect(guest.getByRole('heading', { name: '# general' })).toBeVisible();
  const randomLink = (page: Page) => channelNav(page).getByRole('link', { name: /# random/ });
  await expect(randomLink(guest).getByRole('img')).toHaveCount(0); // 参加した時点では、履歴はなく、未読もない

  // --- 未読数: 見ていないチャンネルへの、他の人の投稿で、バッジが増える(太字)。自分の画面には、出ない ---
  await sendMessage(owner, '一つ目');
  await expect(randomLink(guest).getByRole('img', { name: '未読 1 件' })).toBeVisible();
  await expect(randomLink(guest)).toHaveClass(/unread/);
  await sendMessage(owner, '二つ目');
  await expect(randomLink(guest).getByRole('img', { name: '未読 2 件' })).toBeVisible();
  await expect(randomLink(owner).getByRole('img')).toHaveCount(0);

  // --- ゲストが開くと、既読になり、バッジが消える ---
  await randomLink(guest).click();
  await expect(messagesOf(guest).getByText('二つ目')).toBeVisible();
  await expect(randomLink(guest).getByRole('img')).toHaveCount(0);
  await expect(randomLink(guest)).not.toHaveClass(/unread/);

  // --- 見ているチャンネルへの投稿では、バッジは付かない(見ている間は、そのまま、既読) ---
  await sendMessage(owner, '見ている間の投稿');
  await expect(messagesOf(guest).getByText('見ている間の投稿')).toBeVisible();
  await expect(randomLink(guest).getByRole('img')).toHaveCount(0);

  // --- メンション: 見ていないチャンネルで、自分宛なら、強調のバッジが出る。開くと消える ---
  await channelNav(guest).getByRole('link', { name: '# general' }).click();
  await expect(guest.getByRole('heading', { name: '# general' })).toBeVisible();
  await sendMessage(owner, `@${guestName} 見てください`);
  await expect(randomLink(guest).getByRole('img', { name: 'メンション 1 件' })).toBeVisible();
  await expect(randomLink(guest).getByRole('img', { name: '未読 1 件' })).toBeVisible();
  // リロードしても、サーバーの値で、同じバッジが出る
  await guest.reload();
  await expect(randomLink(guest).getByRole('img', { name: 'メンション 1 件' })).toBeVisible();
  await randomLink(guest).click();
  await expect(guest.getByText(`@${guestName} 見てください`)).toBeVisible();
  await expect(randomLink(guest).getByRole('img')).toHaveCount(0);

  // --- スレッド: ゲストの投稿に、オーナーが返信すると、「スレッド」の項目にバッジが出る ---
  await channelNav(guest).getByRole('link', { name: '# general' }).click();
  await expect(guest.getByRole('heading', { name: '# general' })).toBeVisible();
  await sendMessage(guest, 'ゲストの投稿');
  await expect(messagesOf(guest).getByText('ゲストの投稿')).toBeVisible();
  await channelNav(owner).getByRole('link', { name: '# general' }).click();
  const parentOf = (page: Page) =>
    messagesOf(page).getByRole('listitem').filter({ hasText: 'ゲストの投稿' });
  await expect(parentOf(owner)).toBeVisible();
  await parentOf(owner).getByRole('button', { name: '返信', exact: true }).click();
  const ownerPanel = owner.getByRole('complementary', { name: 'スレッド' });
  await ownerPanel.getByRole('textbox', { name: '返信', exact: true }).fill('オーナーの返信');
  await ownerPanel.getByRole('textbox', { name: '返信', exact: true }).press('Enter');
  await expect(ownerPanel.getByText('オーナーの返信')).toBeVisible();

  const threadsLink = (page: Page) =>
    page
      .getByRole('navigation', { name: 'スレッドの項目' })
      .getByRole('link', { name: /スレッド/ });
  await expect(threadsLink(guest).getByRole('img', { name: '未読 1 件' })).toBeVisible();
  // チャンネルの未読数は、増えない(スレッドの返信は、数えない)
  await expect(
    channelNav(guest)
      .getByRole('link', { name: /# general/ })
      .getByRole('img'),
  ).toHaveCount(0);
  // 返信した本人(オーナー)には、スレッドの未読が出ない
  await expect(threadsLink(owner).getByRole('img')).toHaveCount(0);

  // --- 「スレッド」の一覧から、スレッドを開くと、既読になり、バッジが消える ---
  await threadsLink(guest).click();
  const entry = guest.getByRole('list', { name: '参加しているスレッド' }).getByRole('link');
  await expect(entry).toContainText('ゲストの投稿');
  await expect(entry.getByRole('img', { name: '未読 1 件' })).toBeVisible();
  await entry.click();
  const guestPanel = guest.getByRole('complementary', { name: 'スレッド' });
  await expect(guestPanel.getByText('オーナーの返信')).toBeVisible();
  await expect(threadsLink(guest).getByRole('img')).toHaveCount(0);
  await expect(threadsLink(guest)).not.toHaveClass(/unread/);

  // --- パネルを開いている間の、新しい返信は、未読に足されない ---
  await ownerPanel.getByRole('textbox', { name: '返信', exact: true }).fill('二つ目の返信');
  await ownerPanel.getByRole('textbox', { name: '返信', exact: true }).press('Enter');
  await expect(guestPanel.getByText('二つ目の返信')).toBeVisible();
  await expect(threadsLink(guest).getByRole('img')).toHaveCount(0);
});
