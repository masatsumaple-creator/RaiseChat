# セキュリティの運用メモ

## 依存の脆弱性(`pnpm audit`)

CI で `pnpm audit --audit-level high` を実行する。重大度が high 以上が見つかったら、失敗する。
失敗したら、依存を更新して直す。更新できないときは、下の「許容している指摘」に、理由と見直しの条件を書いて、許容する。

### 許容している指摘

| 重大度 | パッケージ | 内容 | 理由 | 見直しの条件 |
|---|---|---|---|---|
| moderate | esbuild(`drizzle-kit` → `@esbuild-kit/*` 経由。GHSA-67mh-4wv8-2f99) | esbuild の開発サーバーが、任意のサイトからのリクエストを受け付ける | 開発用の CLI(`drizzle-kit`)の中の古い esbuild。esbuild の開発サーバー(serve)は、起動しない。本番の成果物にも入らない。CI の基準(high 以上)にも当たらない | `drizzle-kit` が、esbuild 0.25 以上に更新されたら、依存を更新する |

## セキュリティヘッダ(T43)

サーバー(Fastify)が、全応答に付ける(`apps/server/src/security-headers.ts`)。

- `Content-Security-Policy`: 同じオリジンだけ(`default-src 'self'`、`script-src 'self'`、`frame-ancestors 'none'`、など)。インラインのスクリプト・`eval` は許さない。添付・アバターは、より厳しい `default-src 'none'; sandbox` のまま
- `X-Content-Type-Options: nosniff`、`X-Frame-Options: DENY`、`Referrer-Policy: same-origin`
- `Permissions-Policy`: カメラ・マイク・位置情報などを無効にする(通知は、許可の対象として残す)
- `Strict-Transport-Security`: 本番(HTTPS)だけ

画面(HTML)の配信は、T44 で、同じサーバーから行う。そのため、同じヘッダが、画面にも付く。
開発用の Vite のサーバーには、付けない(開発用のスクリプトが、インラインのため)。

## ログ

- Cookie・Authorization は、ログに出さない(pino の redact)
- リクエストのログは、メソッド・URL・ホスト・接続元だけ。ヘッダ全体は出さない
- 招待のトークンは、URL に入るため、ログでは `/api/invitations/[redacted]` に置き換える
- エラーのログから、SQL のパラメータ(ユーザー名・ハッシュなど)を除く
