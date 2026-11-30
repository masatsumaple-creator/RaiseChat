import { expect, test, type Page } from '@playwright/test';
import {
  createWorkspace,
  issueInvitation,
  newPerson,
  register,
  registerFromForm,
  sendMessage,
} from './helpers';

const wsNav = (page: Page) => page.getByRole('navigation', { name: 'ワークスペース' });
const channelNav = (page: Page) => page.getByRole('navigation', { name: 'チャンネル' });

/**
 * ブラウザの中で動く、偽の Notification(addInitScript に渡す)。許可の状態を指定できる。
 * 作られた通知は window.__notifications に、許可を求めた回数は window.__permissionRequests に、記録する。
 * 許可を求めると、'default' なら、許可される(granted)。
 */
function fakeNotificationScript(initial: 'granted' | 'default' | 'denied') {
  return `(() => {
    window.__notifications = [];
    window.__permissionRequests = 0;
    let permission = ${JSON.stringify(initial)};
    class FakeNotification {
      static get permission() { return permission; }
      static async requestPermission() {
        window.__permissionRequests += 1;
        if (permission === 'default') permission = 'granted';
        return permission;
      }
      constructor(title, options) {
        this.title = title;
        this.body = options && options.body;
        this.tag = options && options.tag;
        this.onclick = null;
        window.__notifications.push(this);
      }
      close() {}
    }
    window.Notification = FakeNotification;
  })();`;
}

/** オーナーが、「部屋A」と「部屋B」を作り、ゲストが、両方に参加する。ゲストは、部屋A を開いた状態で返る */
async function twoWorkspaces(owner: Page, guest: Page, suffix: string, guestName: string) {
  await register(owner, `bgo_${suffix}`);
  await createWorkspace(owner, '部屋A');
  const inviteA = await issueInvitation(owner);
  await guest.goto(inviteA);
  await guest.getByRole('link', { name: '新規登録' }).click();
  await registerFromForm(guest, guestName);
  await guest.getByRole('button', { name: '参加する' }).click();
  await expect(guest.getByRole('heading', { name: '部屋A' })).toBeVisible();

  await owner.goto('/workspaces/new');
  await createWorkspace(owner, '部屋B');
  await expect(owner.getByRole('heading', { name: '# general' })).toBeVisible();
  const inviteB = await issueInvitation(owner);
  await guest.goto(inviteB);
  await guest.getByRole('button', { name: '参加する' }).click();
  await expect(guest.getByRole('heading', { name: '部屋B' })).toBeVisible();
  await wsNav(guest).getByRole('link', { name: '部屋A' }).click();
  await expect(guest.getByRole('heading', { name: '部屋A' })).toBeVisible();
  await expect(guest.getByRole('heading', { name: '# general' })).toBeVisible();
  // オーナーは、部屋B の general を開いている
  await owner.goto(
    (await owner.evaluate(() => location.pathname)).split('/').slice(0, 3).join('/'),
  );
  await expect(owner.getByRole('heading', { name: '# general' })).toBeVisible();
}

test('別のワークスペースの投稿・メンションで、切り替えのバッジが出て、開くと消える', async ({
  browser,
}) => {
  const suffix = Date.now().toString(36);
  const guestName = `bgg_${suffix}`;
  const owner = await newPerson(browser);
  const guest = await newPerson(browser);
  await twoWorkspaces(owner, guest, suffix, guestName);

  const linkB = wsNav(guest).getByRole('link', { name: /部屋B/ });
  const linkA = wsNav(guest).getByRole('link', { name: /部屋A/ });
  // 何もないうちは、バッジがない
  await expect(linkB.getByRole('img')).toHaveCount(0);

  // --- 別のワークスペース(部屋B)への投稿: 未読のドットが出る(メンションの数は、0) ---
  await sendMessage(owner, '部屋Bの投稿');
  await expect(linkB.getByRole('img', { name: '未読あり' })).toBeVisible();
  await expect(linkB).toHaveClass(/unread/);
  // 表示中のワークスペース(部屋A)には、バッジを出さない
  await expect(linkA.getByRole('img')).toHaveCount(0);

  // --- 自分宛のメンション: 数の強調バッジが出る ---
  await sendMessage(owner, `@${guestName} 部屋Bから`);
  await expect(linkB.getByRole('img', { name: 'メンション 1 件' })).toBeVisible();
  // リロードしても、サーバーの値で、同じバッジが出る
  await guest.reload();
  await expect(
    wsNav(guest).getByRole('link', { name: /部屋B/ }).getByRole('img', { name: 'メンション 1 件' }),
  ).toBeVisible();

  // --- 部屋B を開くと(最新まで見て、既読になり)、部屋A に戻ったとき、バッジが消えている ---
  await wsNav(guest).getByRole('link', { name: /部屋B/ }).click();
  await expect(guest.getByRole('heading', { name: '部屋B' })).toBeVisible();
  await expect(guest.getByText(`@${guestName} 部屋Bから`)).toBeVisible();
  // 表示中の部屋B には、バッジがない
  await expect(wsNav(guest).getByRole('link', { name: /部屋B/ }).getByRole('img')).toHaveCount(0);
  await wsNav(guest).getByRole('link', { name: /部屋A/ }).click();
  await expect(guest.getByRole('heading', { name: '部屋A' })).toBeVisible();
  await expect(wsNav(guest).getByRole('link', { name: /部屋B/ }).getByRole('img')).toHaveCount(0);
  await expect(wsNav(guest).getByRole('link', { name: /部屋B/ })).not.toHaveClass(/unread/);
});

test('メンションのブラウザの通知: 許可されていれば、見ていないチャンネルで出る(本文なし)。見ているときは出ない。押すと開く', async ({
  browser,
}) => {
  const suffix = Date.now().toString(36);
  const guestName = `bnn_${suffix}`;
  const owner = await newPerson(browser);
  // ゲストは、通知を許可した状態(偽の Notification)にして、作られた通知を、記録する。
  // ヘッドレスの Chromium は、許可しても、Notification.permission が denied になるため、本物には頼らない
  const guestContext = await browser.newContext();
  await guestContext.addInitScript(fakeNotificationScript('granted'));
  const guest = await guestContext.newPage();

  await register(owner, `bno_${suffix}`);
  await createWorkspace(owner, '通知の部屋');
  const invite = await issueInvitation(owner);
  await guest.goto(invite);
  await guest.getByRole('link', { name: '新規登録' }).click();
  await registerFromForm(guest, guestName);
  await guest.getByRole('button', { name: '参加する' }).click();
  await expect(guest.getByRole('heading', { name: '# general' })).toBeVisible();
  // 許可済みなので、許可を求めるボタンは、出ない
  await expect(guest.getByRole('button', { name: 'メンションの通知を許可' })).toHaveCount(0);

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
  await channelNav(guest).getByRole('link', { name: '# general' }).click();
  await expect(guest.getByRole('heading', { name: '# general' })).toBeVisible();

  const notifications = () =>
    guest.evaluate(() =>
      (
        window as unknown as {
          __notifications: Array<{ title: string; body: string; tag: string }>;
        }
      ).__notifications.map((n) => ({ title: n.title, body: n.body, tag: n.tag })),
    );

  // --- 見ていないチャンネル(random)でのメンション: 通知が出る。本文は含まれない ---
  await sendMessage(owner, `@${guestName} 秘密の本文です`);
  await expect.poll(async () => (await notifications()).length).toBe(1);
  const [first] = await notifications();
  expect(first!.title).toBe('メンションされました');
  expect(first!.body).toBe('# random');
  expect(JSON.stringify(first)).not.toContain('秘密の本文');

  // --- 通知を押すと、そのチャンネルが開く ---
  await guest.evaluate(() =>
    (
      window as unknown as { __notifications: Array<{ onclick: () => void }> }
    ).__notifications[0]!.onclick(),
  );
  await expect(guest.getByRole('heading', { name: '# random' })).toBeVisible();
  await expect(guest.getByText('秘密の本文です')).toBeVisible();

  // --- いま見ているチャンネルでのメンションは、通知しない ---
  await sendMessage(owner, `@${guestName} 見ている間`);
  await expect(guest.getByText('見ている間')).toBeVisible();
  await guest.waitForTimeout(500);
  expect(await notifications()).toHaveLength(1);

  await guestContext.close();
});

test('通知の許可が未決定のブラウザでは、許可を求めるボタンが出る。押すまでは求めず、押すと許可を求めて、ボタンが消える', async ({
  browser,
}) => {
  const suffix = Date.now().toString(36);
  const context = await browser.newContext();
  await context.addInitScript(fakeNotificationScript('default'));
  const page = await context.newPage();
  await register(page, `bnd_${suffix}`);
  const button = page.getByRole('button', { name: 'メンションの通知を許可' });
  await expect(button).toBeVisible();
  // 押すまでは、許可を求めていない
  expect(
    await page.evaluate(
      () => (window as unknown as { __permissionRequests: number }).__permissionRequests,
    ),
  ).toBe(0);
  await button.click();
  await expect(button).toHaveCount(0);
  expect(
    await page.evaluate(
      () => (window as unknown as { __permissionRequests: number }).__permissionRequests,
    ),
  ).toBe(1);
  await context.close();
});

test('通知を拒否したブラウザでは、拒否されている旨の案内だけが出る(ボタンは出ない)', async ({
  browser,
}) => {
  const suffix = Date.now().toString(36);
  const context = await browser.newContext();
  await context.addInitScript(fakeNotificationScript('denied'));
  const page = await context.newPage();
  await register(page, `bnx_${suffix}`);
  await expect(page.getByText(/ブラウザの通知は、拒否されています/)).toBeVisible();
  await expect(page.getByRole('button', { name: 'メンションの通知を許可' })).toHaveCount(0);
  await context.close();
});
