import { expect, test, type Page } from '@playwright/test';
import { newPerson, PASSWORD } from './helpers';

// 注意: 再設定の試行は、同じ接続元(E2E では、すべて localhost)から、15 分に 30 回までに制限される(FR-005)。
// この仕様は、1 回の実行で、約 6 回の試行をする。--repeat-each を使うときは、4 までにする(サーバーは、実行ごとに、
// 起動し直すため、制限の記憶は、実行をまたがない)。超えると、429 の案内が出て、失敗する
const NEW_PASSWORD = 'brand-new-password-1';
const THIRD_PASSWORD = 'third-password-333';

/** 登録して、リカバリーコードを控え、保存の確認を済ませて、ログイン済みの画面へ進む */
async function registerAndKeepCode(page: Page, username: string): Promise<string> {
  await page.goto('/register');
  await page.getByLabel('ユーザー名').fill(username);
  await page.getByLabel(/^パスワード/).fill(PASSWORD);
  await page.getByRole('button', { name: '登録' }).click();
  const code = (await page.getByTestId('recovery-code').textContent())!;
  await page.getByLabel('リカバリーコードを保存しました').check();
  await page.getByRole('button', { name: '続ける' }).click();
  return code;
}

async function submitRecover(page: Page, username: string, code: string, password: string) {
  await page.getByLabel('ユーザー名').fill(username);
  await page.getByLabel('リカバリーコード').fill(code);
  await page.getByLabel(/^新しいパスワード\(\d+ 文字以上\)$/).fill(password);
  await page.getByLabel('新しいパスワード(確認)').fill(password);
  await page.getByRole('button', { name: '再設定' }).click();
}

async function login(page: Page, username: string, password: string) {
  await page.getByLabel('ユーザー名').fill(username);
  await page.getByLabel('パスワード').fill(password);
  await page.getByRole('button', { name: 'ログイン' }).click();
}

test('リカバリーコードで、パスワードを再設定できる。古いコードは使えず、ほかの端末のセッションは、リロードなしに、ログイン画面へ戻る', async ({
  browser,
}) => {
  const suffix = Date.now().toString(36);
  const username = `rcv_${suffix}`;

  // --- 準備: 登録(端末 A)。同じユーザーが、別の端末(B)でも、ログインしている ---
  const deviceA = await newPerson(browser);
  const oldCode = await registerAndKeepCode(deviceA, username);
  await expect(deviceA.getByRole('heading', { name: new RegExp(`ようこそ`) })).toBeVisible();

  const deviceB = await newPerson(browser);
  await deviceB.goto('/login');
  await login(deviceB, username, PASSWORD);
  await expect(deviceB.getByRole('heading', { name: new RegExp('ようこそ') })).toBeVisible();

  // --- 端末 A: ログアウトして、ログイン画面の「パスワードを忘れた場合」から、再設定する ---
  await deviceA.getByRole('button', { name: 'ログアウト' }).click();
  await expect(deviceA.getByRole('heading', { name: 'ログイン' })).toBeVisible();
  await deviceA.getByRole('link', { name: 'パスワードを忘れた場合' }).click();
  await expect(deviceA.getByRole('heading', { name: 'パスワードの再設定' })).toBeVisible();

  // 形式の誤り(確認用の入力が一致しない)は、送る前に示す
  await deviceA.getByLabel('ユーザー名').fill(username);
  await deviceA.getByLabel('リカバリーコード').fill(oldCode);
  await deviceA.getByLabel(/^新しいパスワード\(\d+ 文字以上\)$/).fill(NEW_PASSWORD);
  await deviceA.getByLabel('新しいパスワード(確認)').fill('mismatch-password');
  await deviceA.getByRole('button', { name: '再設定' }).click();
  await expect(deviceA.getByRole('alert')).toContainText('一致しません');

  // 誤ったコード: サーバーの文言(コードの誤りと、ユーザー名の不存在を、区別しない)
  await submitRecover(deviceA, username, 'AAAA-BBBB-CCCC-DDDD-EEEE-FFFF-GGGG', NEW_PASSWORD);
  await expect(deviceA.getByRole('alert')).toHaveText(
    'ユーザー名またはリカバリーコードが正しくありません。',
  );
  await submitRecover(deviceA, `ghost_${suffix}`, oldCode, NEW_PASSWORD);
  await expect(deviceA.getByRole('alert')).toHaveText(
    'ユーザー名またはリカバリーコードが正しくありません。',
  );

  // 正しいコード(空白・小文字でも、通る): 新しいコードが、一度だけ表示される
  await submitRecover(deviceA, username, oldCode.toLowerCase().replaceAll('-', ' '), NEW_PASSWORD);
  await expect(
    deviceA.getByRole('heading', { name: '新しいリカバリーコードを保存してください' }),
  ).toBeVisible();
  const newCode = (await deviceA.getByTestId('recovery-code').textContent())!;
  expect(newCode).toMatch(/^([0-9A-Z]{4}-){6}[0-9A-Z]{4}$/);
  expect(newCode).not.toBe(oldCode);
  // 確認が済むまで、ログインへ進めない
  await expect(deviceA.getByRole('button', { name: 'ログインへ' })).toBeDisabled();

  // --- 端末 B: 再設定で、全セッションが失効し、リロードなしに、ログイン画面へ戻る ---
  await expect(deviceB.getByRole('heading', { name: 'ログイン' })).toBeVisible();
  await expect(deviceB).toHaveURL(/\/login/);

  // --- 端末 A: 確認して、ログイン画面へ。古いパスワードでは入れず、新しいパスワードで入れる ---
  await deviceA.getByLabel('リカバリーコードを保存しました').check();
  await deviceA.getByRole('button', { name: 'ログインへ' }).click();
  await expect(deviceA.getByRole('heading', { name: 'ログイン' })).toBeVisible();
  await expect(deviceA.getByText(newCode)).toHaveCount(0); // 画面を離れたら、コードは残らない
  await login(deviceA, username, PASSWORD);
  await expect(deviceA.getByRole('alert')).toHaveText(
    'ユーザー名またはパスワードが正しくありません。',
  );
  await login(deviceA, username, NEW_PASSWORD);
  await expect(deviceA.getByRole('heading', { name: new RegExp('ようこそ') })).toBeVisible();

  // --- 古いコードは、もう使えない。新しいコードでは、もう一度、再設定できる ---
  await deviceA.getByRole('button', { name: 'ログアウト' }).click();
  await deviceA.goto('/recover');
  await submitRecover(deviceA, username, oldCode, THIRD_PASSWORD);
  await expect(deviceA.getByRole('alert')).toHaveText(
    'ユーザー名またはリカバリーコードが正しくありません。',
  );
  await submitRecover(deviceA, username, newCode, THIRD_PASSWORD);
  await expect(deviceA.getByTestId('recovery-code')).toBeVisible();
  await deviceA.getByLabel('リカバリーコードを保存しました').check();
  await deviceA.getByRole('button', { name: 'ログインへ' }).click();
  await login(deviceA, username, THIRD_PASSWORD);
  await expect(deviceA.getByRole('heading', { name: new RegExp('ようこそ') })).toBeVisible();
});

test('再設定の画面は、リロードすると、新しいコードが消える(ブラウザに残らない)', async ({
  browser,
}) => {
  const suffix = Date.now().toString(36);
  const username = `rcr_${suffix}`;
  const person = await newPerson(browser);
  const code = await registerAndKeepCode(person, username);
  await person.getByRole('button', { name: 'ログアウト' }).click();
  await person.goto('/recover');
  await submitRecover(person, username, code, NEW_PASSWORD);
  const newCode = (await person.getByTestId('recovery-code').textContent())!;
  expect(newCode.length).toBeGreaterThan(0);
  await person.reload();
  await expect(person.getByRole('heading', { name: 'パスワードの再設定' })).toBeVisible();
  await expect(person.getByText(newCode)).toHaveCount(0);
  const stored = await person.evaluate(() =>
    JSON.stringify({ ...window.localStorage, ...window.sessionStorage }),
  );
  expect(stored).not.toContain(newCode);
});
