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

本番では、画面(HTML)も、同じサーバーが配信する(`apps/server/src/static.ts`)。そのため、同じヘッダが、画面にも付く。
開発用の Vite のサーバーには、付けない(開発用のスクリプトが、インラインのため)。

## 認証・認可・入力

- **パスワード**: argon2id でハッシュ化。リカバリーコード(140 ビット)も、同じ方式で、ハッシュ化して保存する。セッションのトークンと、招待のトークンは、SHA-256 のハッシュで保存する(平文は、保存しない)
- **Cookie**: HttpOnly・SameSite=Lax・本番は Secure(開発の http://localhost では、Secure を付けない)
- **CSRF**: 状態を変えるリクエスト(POST・PUT・PATCH・DELETE)は、`ALLOWED_ORIGIN` に一致する `Origin` がないと 403
- **認可**: リクエストごとに、DB で、所属を確認する(キャッシュしない)。他のワークスペース・非参加のチャンネル・他人の DM・添付は、存在を隠した 404(ワークスペースを指定する API で、キックされた人は 403)。全ルートを、機械的に確かめるテストがある(`apps/server/src/routes/security.test.ts`。新しいルートを足して、表に入れ忘れると、失敗する)
- **入力**: すべて zod で検証する(余分な項目・NUL 文字・不正な JSON・大きすぎる本文は、4xx)。SQL は、パラメータ化している(Drizzle)。検索の「%」「_」とバックスラッシュは、エスケープする
- **ファイル**: 形式は、拡張子や Content-Type ではなく、ファイル内容(マジックバイト)で判定する。サイズと数の上限は、サーバーで検証する。取得は、認可つきの URL で、`nosniff` を付ける
- **レート制限**(メモリ上。再起動で、リセットされる): 登録は、同じ接続元から 15 分に 10 回。ログイン・パスワードの再設定は、同じ接続元とユーザー名の組で 15 分に 5 回、同じ接続元の全体で 30 回。招待の無効なトークンの試行は、ユーザーごとに 10 回、接続元の全体で 30 回。リバースプロキシの背後では、`TRUSTED_PROXIES` を設定する
- **WebSocket**: ハンドシェイクで、Origin と、セッションを検証する。ルームは、サーバーが決める(クライアントからの購読は、できない)
- **XSS**: メッセージは、入力のまま保存し、画面で、react-markdown と rehype-sanitize で変換と無害化をする。生の HTML は、描画しない

これらの確認は、[docs/acceptance.md](acceptance.md) の対応表から、テストをたどれる。

## ログ

- Cookie・Authorization は、ログに出さない(pino の redact)
- リクエストのログは、メソッド・URL・ホスト・接続元だけ。ヘッダ全体は出さない
- 招待のトークンは、URL に入るため、ログでは `/api/invitations/[redacted]` に置き換える
- エラーのログから、SQL のパラメータ(ユーザー名・ハッシュなど)を除く
