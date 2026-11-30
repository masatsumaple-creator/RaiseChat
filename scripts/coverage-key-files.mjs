// 重要なロジックのファイルの、カバレッジ(行・分岐)を、表にして表示する(設計書 §13 T45 (2))。
// 目標は、行 90% 以上。足りなくても、失敗にはしない(CI に、数字を出す)。
// 使い方: pnpm test:coverage のあとに、node scripts/coverage-key-files.mjs
import { appendFileSync, existsSync, readFileSync } from 'node:fs';

const SUMMARY = 'coverage/coverage-summary.json';
const TARGET_LINES = 90;

/** 重要なロジック(認可のガード・マークダウンの変換と無害化・メンションの解析・検索のエスケープ・既読と未読の集計・キック・添付の検証) */
const KEY_FILES = [
  [
    '認可のガード',
    [
      'apps/server/src/auth/guards.ts',
      'apps/server/src/auth/workspace-guards.ts',
      'apps/server/src/auth/channel-guards.ts',
      'apps/server/src/auth/message-guards.ts',
      'apps/web/src/auth/guards.tsx',
    ],
  ],
  ['マークダウンの変換と無害化', ['apps/web/src/chat/Markdown.tsx']],
  [
    'メンションの解析',
    [
      'apps/server/src/messages/mentions.ts',
      'packages/shared/src/mention.ts',
      'apps/web/src/chat/mention-text.ts',
    ],
  ],
  ['検索のエスケープ', ['apps/server/src/routes/search.ts', 'apps/web/src/search/excerpt.ts']],
  [
    '既読と未読の集計',
    [
      'apps/server/src/channels/unread.ts',
      'apps/server/src/routes/read.ts',
      'apps/web/src/chat/unread-cache.ts',
      'apps/web/src/chat/view-state.ts',
    ],
  ],
  ['キック', ['apps/server/src/routes/kick.ts']],
  [
    '添付の検証',
    [
      'apps/server/src/storage/media-type.ts',
      'apps/server/src/storage/image-type.ts',
      'apps/server/src/storage/storage.ts',
      'apps/web/src/chat/attachment-rules.ts',
    ],
  ],
];

if (!existsSync(SUMMARY)) {
  console.error(`${SUMMARY} がありません。先に pnpm test:coverage を実行してください`);
  process.exit(1);
}
const summary = JSON.parse(readFileSync(SUMMARY, 'utf8'));
const normalize = (file) => file.replace(/\\/g, '/');
const byFile = new Map(Object.entries(summary).map(([file, v]) => [normalize(file), v]));
const find = (relative) => [...byFile].find(([file]) => file.endsWith(`/${relative}`))?.[1];

const lines = [];
lines.push('| 分野 | ファイル | 行 | 分岐 | 目標(行 90%) |', '|---|---|---:|---:|:---:|');
let below = 0;
for (const [area, files] of KEY_FILES) {
  for (const file of files) {
    const v = find(file);
    if (!v) {
      lines.push(`| ${area} | ${file} | (計測なし) | | |`);
      below += 1;
      continue;
    }
    const ok = v.lines.pct >= TARGET_LINES;
    if (!ok) below += 1;
    lines.push(
      `| ${area} | ${file} | ${v.lines.pct}% | ${v.branches.pct}% | ${ok ? '達成' : '未達'} |`,
    );
  }
}
const total = summary.total;
lines.push(
  '',
  `全体: 行 ${total.lines.pct}% / 分岐 ${total.branches.pct}%(全体の数字には、こだわらない)`,
);
lines.push(`重要なロジックのファイルで、行 ${TARGET_LINES}% に届いていないもの: ${below} 件`);

const text = lines.join('\n');
console.log(text);
// GitHub Actions のジョブの要約にも出す
if (process.env.GITHUB_STEP_SUMMARY)
  appendFileSync(process.env.GITHUB_STEP_SUMMARY, `## カバレッジ\n\n${text}\n`);
