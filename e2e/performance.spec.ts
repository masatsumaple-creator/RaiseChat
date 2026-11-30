import { expect, test, type Page } from '@playwright/test';
import { createWorkspace, issueInvitation, newPerson, register, registerFromForm } from './helpers';

// 性能(要件定義書 §5・FR-101): 投稿から、他のクライアントの画面に表示されるまで、通常 1 秒以内(目標)。
// ローカルの E2E で、おおよそ確かめる(設計書 §13 T46)。投稿の送信の直前から、相手の画面にメッセージが現れた瞬間までを、
// 相手のページの中の MutationObserver で測る(Playwright の待ちの間隔の分の誤差を、入れない)。同じ PC の時計なので、比べられる。
// 判定: 中央値が 1 秒未満、遅い方の 1 件を除いても 2 秒未満(CI の 1 回の揺れで、落とさないため)。
// Firefox・WebKit は、前面にない相手のページのタイマー・描画が、1 秒単位に間引かれ(バックグラウンドのタイマーの制限)、
// 実際の利用(前面のタブ)の遅さを測れないため、Chromium だけで測る(黙って飛ばさず、ここに理由を書く)。

const SAMPLES = 12;

/** 相手のページに、指定の文字列が現れた時刻(Date.now())を、記録させる */
async function watchAppearance(page: Page, markers: string[]) {
  await page.evaluate((list) => {
    const seen: Record<string, number> = {};
    (window as unknown as { __seen: Record<string, number> }).__seen = seen;
    const check = () => {
      const text = document.body.innerText;
      for (const m of list) if (seen[m] === undefined && text.includes(m)) seen[m] = Date.now();
    };
    new MutationObserver(check).observe(document.body, {
      subtree: true,
      childList: true,
      characterData: true,
    });
  }, markers);
}

test('投稿から相手の画面に表示されるまで、通常 1 秒以内(中央値 1 秒未満)', async ({
  browser,
}, testInfo) => {
  test.skip(
    testInfo.project.name !== 'chromium',
    'Firefox・WebKit は、前面にない相手のページのタイマー・描画が 1 秒単位に間引かれ、実際の利用の遅さを測れない(chat.spec.ts の判定に、同じ理由を書いた)',
  );
  const suffix = Date.now().toString(36);

  const owner = await newPerson(browser);
  await register(owner, `perf_o_${suffix}`);
  await createWorkspace(owner, '性能の確認');
  const invitePath = await issueInvitation(owner);
  const guest = await newPerson(browser);
  await guest.goto(invitePath);
  await guest.getByRole('link', { name: '新規登録' }).click();
  await registerFromForm(guest, `perf_g_${suffix}`);
  await guest.getByRole('button', { name: '参加する' }).click();
  await expect(guest.getByRole('heading', { name: '# general' })).toBeVisible();
  await owner
    .getByRole('navigation', { name: 'チャンネル' })
    .getByRole('link', { name: '# general' })
    .click();
  await expect(owner.getByRole('heading', { name: '# general' })).toBeVisible();

  const markers = Array.from({ length: SAMPLES + 1 }, (_, i) => `perf-${suffix}-${i}`);
  await watchAppearance(guest, markers);
  const box = owner.getByRole('textbox', { name: 'メッセージ' });

  const latencies: number[] = [];
  for (const [i, marker] of markers.entries()) {
    await box.fill(marker);
    const sentAt = Date.now();
    await box.press('Enter');
    await expect
      .poll(
        () =>
          guest.evaluate(
            (m) => (window as unknown as { __seen: Record<string, number> }).__seen[m] ?? null,
            marker,
          ),
        { message: `${marker} が、相手の画面に現れる`, timeout: 10_000 },
      )
      .not.toBeNull();
    const seenAt = await guest.evaluate(
      (m) => (window as unknown as { __seen: Record<string, number> }).__seen[m]!,
      marker,
    );
    // 最初の 1 件は、接続・描画の準備(初回)を含むため、数えない
    if (i > 0) latencies.push(seenAt - sentAt);
  }

  const sorted = [...latencies].sort((a, b) => a - b);
  const median = sorted[Math.floor(sorted.length / 2)]!;
  const secondSlowest = sorted[sorted.length - 2]!;
  testInfo.annotations.push({
    type: '性能',
    description: `投稿から相手の画面まで(${SAMPLES} 件): 中央値 ${median}ms / 最大 ${sorted[sorted.length - 1]}ms`,
  });
  expect(median, `中央値 ${median}ms(各回: ${latencies.join(', ')})`).toBeLessThan(1000);
  expect(secondSlowest, `遅い方の 1 件を除いた最大 ${secondSlowest}ms`).toBeLessThan(2000);
});
