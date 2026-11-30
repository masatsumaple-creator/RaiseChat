import { expect, test } from '@playwright/test';
import { createWorkspace, issueInvitation, newPerson, register, registerFromForm } from './helpers';

test('チャンネルの削除とキックが、相手の画面に、リロードなしで反映される。解除と再招待で戻れる', async ({
  browser,
}) => {
  const suffix = Date.now().toString(36);
  const guestName = `kdg_${suffix}`;

  // --- 準備: オーナーが「部屋 A」を作り、ゲストが招待リンクで参加する。ゲストは、別の「部屋 B」も持つ ---
  const owner = await newPerson(browser);
  await register(owner, `kdo_${suffix}`);
  await createWorkspace(owner, '部屋A');
  await expect(owner.getByRole('heading', { name: '# general' })).toBeVisible();
  const invitePath = await issueInvitation(owner);

  const guest = await newPerson(browser);
  await guest.goto(invitePath);
  await guest.getByRole('link', { name: '新規登録' }).click();
  await registerFromForm(guest, guestName);
  await guest.getByRole('button', { name: '参加する' }).click();
  await expect(guest.getByRole('heading', { name: '# general' })).toBeVisible();
  await guest.goto('/workspaces/new');
  await createWorkspace(guest, '部屋B');
  const wsNav = (page: typeof guest) => page.getByRole('navigation', { name: 'ワークスペース' });
  await expect(wsNav(guest).getByRole('link', { name: '部屋A' })).toBeVisible();
  await expect(wsNav(guest).getByRole('link', { name: '部屋B' })).toBeVisible();

  // --- オーナーが、パブリックのチャンネルを作り、ゲストが参加する ---
  await owner.getByRole('link', { name: 'チャンネルを作成' }).click();
  await owner.getByLabel('チャンネル名').fill('おしゃべり');
  await owner.getByRole('button', { name: '作成' }).click();
  await expect(owner.getByRole('heading', { name: '# おしゃべり' })).toBeVisible();
  await wsNav(guest).getByRole('link', { name: '部屋A' }).click();
  await guest.getByRole('link', { name: 'チャンネルを探す' }).click();
  await guest
    .getByRole('list', { name: '参加できるチャンネル' })
    .getByRole('listitem')
    .filter({ hasText: 'おしゃべり' })
    .getByRole('button', { name: '参加' })
    .click();
  await expect(guest.getByRole('heading', { name: '# おしゃべり' })).toBeVisible();

  // --- チャンネルの削除: 開いている相手の画面に案内が出て、先頭へ移り、サイドバーから消える ---
  await owner.getByRole('link', { name: 'メンバー', exact: true }).click();
  await expect(owner.getByRole('heading', { name: 'チャンネルの管理' })).toBeVisible();
  await owner.getByRole('button', { name: 'おしゃべり を削除' }).click();
  // キャンセルでは、消えない
  await owner.getByRole('button', { name: 'キャンセル' }).click();
  await expect(guest.getByRole('heading', { name: '# おしゃべり' })).toBeVisible();
  await owner.getByRole('button', { name: 'おしゃべり を削除' }).click();
  await expect(owner.getByRole('alertdialog')).toContainText(
    'チャンネル「おしゃべり」を削除しますか?',
  );
  await owner.getByRole('button', { name: '削除する' }).click();
  await expect(guest.getByText('チャンネル「おしゃべり」は、削除されました。')).toBeVisible();
  await expect(guest.getByRole('heading', { name: '# general' })).toBeVisible();
  await expect(
    guest
      .getByRole('navigation', { name: 'チャンネル' })
      .getByRole('link', { name: '# おしゃべり' }),
  ).toHaveCount(0);
  await expect(owner.getByRole('list', { name: 'チャンネル' }).getByText('おしゃべり')).toHaveCount(
    0,
  );
  // 既定チャンネルには、削除の操作が出ない
  await expect(owner.getByRole('button', { name: 'general を削除' })).toHaveCount(0);
  await guest.getByRole('button', { name: '閉じる' }).click();

  // --- キック: 相手の画面が、リロードなしに、閉じられる(ほかのワークスペースは、使い続けられる) ---
  await expect(guest.getByRole('heading', { name: '# general' })).toBeVisible();
  await owner.getByRole('button', { name: `${guestName} をキック` }).click();
  await expect(owner.getByRole('alertdialog')).toContainText(`${guestName} をキックしますか?`);
  await owner.getByRole('button', { name: 'キャンセル' }).click();
  await expect(guest.getByRole('heading', { name: '# general' })).toBeVisible();
  await owner.getByRole('button', { name: `${guestName} をキック` }).click();
  await owner.getByRole('button', { name: 'キックする' }).click();

  await expect(guest.getByText('ワークスペース「部屋A」から、外されました。')).toBeVisible();
  // 部屋 A の表示は閉じられ、部屋 B へ移る
  await expect(guest.getByRole('heading', { name: '部屋B' })).toBeVisible();
  await expect(wsNav(guest).getByRole('link', { name: '部屋A' })).toHaveCount(0);
  await expect(wsNav(guest).getByRole('link', { name: '部屋B' })).toBeVisible();
  await expect(guest.getByRole('heading', { name: '# general' })).toBeVisible(); // 部屋 B の general
  // オーナーの画面: メンバー一覧から外れ、キック済みの一覧に出る
  await expect(
    owner.getByRole('list', { name: 'メンバー' }).getByText(new RegExp(guestName)),
  ).toHaveCount(0);
  await expect(owner.getByRole('list', { name: 'キック済み' })).toContainText(guestName);

  // --- キックされたユーザーは、有効な招待リンクでも、再参加できない ---
  await guest.goto(invitePath);
  await expect(guest.getByRole('alert')).toContainText('この招待リンクは、無効です');

  // --- 解除しただけでは、参加しない。招待リンクで、再参加できる(以前のチャンネルには、戻らない) ---
  await owner
    .getByRole('list', { name: 'キック済み' })
    .getByRole('button', { name: 'キックを解除' })
    .click();
  await owner.getByRole('button', { name: '解除する' }).click();
  await expect(owner.getByText('キック済みのユーザーは、いません。')).toBeVisible();
  // 解除しただけでは、参加しない(ワークスペースの一覧に、戻らない)。招待リンクが有効なら、参加の操作ができる
  await guest.goto('/');
  await expect(wsNav(guest).getByRole('link', { name: '部屋A' })).toHaveCount(0);
  await guest.goto(invitePath);
  await expect(guest.getByRole('button', { name: '参加する' })).toBeVisible();
  await expect(wsNav(guest).getByRole('link', { name: '部屋A' })).toHaveCount(0);
  await guest.getByRole('button', { name: '参加する' }).click();
  await expect(guest.getByRole('heading', { name: '部屋A' })).toBeVisible();
  await expect(guest.getByRole('heading', { name: '# general' })).toBeVisible();
  await expect(wsNav(guest).getByRole('link', { name: '部屋A' })).toBeVisible();
});
