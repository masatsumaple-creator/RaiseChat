# RaiseChat

小規模のチーム向けの、ブラウザで使うチャットアプリ(個人開発。同時接続数十人、ワークスペース数個から十数個の規模)。要件は [docs/requirements.md](docs/requirements.md)、設計は [docs/design.md](docs/design.md)、要件ごとの確認(受入基準とテストの対応表)は [docs/acceptance.md](docs/acceptance.md)、セキュリティの対策は [docs/security.md](docs/security.md)。

## 機能

- **アカウント**: ユーザー名とパスワードで登録・ログイン・ログアウト。登録時にリカバリーコードを一度だけ表示し、パスワードを忘れたときは、ユーザー名とリカバリーコードで再設定できる(再設定すると、全端末のセッションが切れる)。表示名・ステータス・アバターの変更
- **ワークスペース**: 複数のワークスペースに所属し、画面で切り替える。切り替えに、ほかのワークスペースのメンション数と未読のドットを表示する。オーナーは、期限・回数つきの招待リンクの発行と取り消し、メンバーのキックと解除、チャンネルの削除ができる
- **チャンネルと DM**: パブリック・プライベートのチャンネル(参加・退出・招待)、同じワークスペース内の 1 対 1 の DM
- **メッセージ**: 投稿・編集・削除、スレッド返信、マークダウン(HTML は無害化)、画像・動画の添付(画像 10MB・動画 50MB・1 投稿 5 ファイルまで)、絵文字リアクション、@メンション(入力中の補完・強調)、検索(日本語 2 文字から)。相手の画面には、リロードなしに(通常 1 秒以内に)反映される
- **通知(ブラウザ上)**: チャンネル・DM・スレッドの未読数と、メンション数のバッジ。メンションは、ブラウザの通知(許可制)でも知らせる。チャンネルごとのミュート(未読バッジを出さない。メンションは通知する)
- **運用**: 画面のビルドをサーバーが同じオリジンで配信、セキュリティヘッダ、レート制限、DB のバックアップと復元、終了の処理(後述)

対応ブラウザ: 最新の Chrome / Edge / Firefox / Safari のデスクトップ版。

## 開発フロー

1. `main` から作業ブランチを切る
2. PR を作成する(ドラフトの間は自動レビューされない)
3. Claude Code が自動でレビューコメントを投稿する
4. 指摘を確認・修正して push する(push のたびに再レビュー)
5. 問題なければ人がマージする

## 開発環境のセットアップ

前提: Node.js 22 以上。

```sh
corepack enable        # pnpm を使えるようにする(初回のみ。次の注を参照)
pnpm install
pnpm lint              # ESLint
pnpm typecheck         # 型チェック
pnpm test              # Vitest(サーバー・画面・共通。先に pnpm db:up が必要。詳しくは「テスト」)
pnpm format            # Prettier で整形
```

注: Windows で Node.js を `C:\Program Files\nodejs` に入れている場合、`corepack enable` は、管理者権限がないと `EPERM` で失敗する。その場合は、代わりに `npm install -g pnpm@<バージョン>`(ユーザー領域に入るため、管理者権限は不要)を実行する。`<バージョン>` は、`package.json` の `packageManager` に書かれたバージョンに合わせる(例: `pnpm@12.23.0` なら `npm install -g pnpm@12.23.0`)。更新漏れを避けるため、バージョンは、ここに直接は書かない。

構成: `apps/server`(API・WebSocket)、`apps/web`(画面)、`packages/shared`(共通コード)、`e2e`(Playwright)、`docs`(要件・設計・受入基準の対応表・セキュリティ)。

## データベース(ローカル)

Docker が必要。

```sh
pnpm db:up          # docker compose で PostgreSQL 16 を起動する
pnpm db:migrate     # マイグレーションを適用する
pnpm db:generate    # apps/server/src/db/schema.ts を変えたとき、マイグレーションを生成する
pnpm db:down        # 停止する
```

接続先は、環境変数 `DATABASE_URL`(未設定なら、docker compose の既定値)。テストは、テストごとに一時的な DB を作って削除するため、先に `pnpm db:up` が必要。

## サーバーの起動

```sh
cp .env.example .env   # 初回のみ。必要に応じて編集する
pnpm dev:server        # apps/server を、ファイルの変更を監視しながら起動する(既定は http://localhost:3000)
```

`GET /health` で、動作を確認できる。状態を変えるリクエスト(POST・PUT・PATCH・DELETE)は、`ALLOWED_ORIGIN` に一致する `Origin` ヘッダがないと、403 になる(CSRF 対策。設計書 §4.1)。

## テスト

| 種類 | コマンド | 内容 |
|---|---|---|
| 単体・結合 | `pnpm test` | Vitest。サーバーは、実際の PostgreSQL(テストごとに一時的な DB を作る)に対する結合テスト。画面は、部品と、数の管理の単体テスト。先に `pnpm db:up` が必要 |
| カバレッジ | `pnpm test:coverage` → `node scripts/coverage-key-files.mjs` | 重要なロジック(認可のガード・マークダウンの変換と無害化・メンションの解析・検索のエスケープ・既読と未読の集計・キック・添付の検証)のファイルごとの行・分岐の表を出す。目標は、行 90% 以上(CI に表示する。失敗の条件にはしない) |
| E2E | `pnpm test:e2e` | Playwright。2 人の画面を、Chromium・Firefox・WebKit の 3 つのエンジンで動かす(下記) |
| 受入基準 | `pnpm test`(`apps/server/src/acceptance.test.ts`) | [docs/acceptance.md](docs/acceptance.md) の、全 FR・非機能要件と、確かめるテストの対応表が、実在するテストを指していることを、機械的に確かめる |

CI(`.github/workflows/ci.yml`)は、lint・型・フォーマット・テスト(カバレッジつき)・E2E(3 つのエンジン)・依存の監査(`pnpm audit`。重大度が高以上)を、すべて実行する。

### E2E テスト(Playwright)

```sh
pnpm exec playwright install chromium firefox webkit   # 初回のみ(Linux では、--with-deps を付ける)
pnpm test:e2e                                          # 先に pnpm db:up が必要
pnpm test:e2e --project=chromium                       # エンジンを絞る(chromium / firefox / webkit)
```

専用の DB(`raisechat_e2e`。毎回、作り直す)と専用のポート(サーバー 3100・画面 5273)で、サーバーと画面を自動で起動する。開発用の DB・ポートには、触れない。E2E のサーバーだけ、レート制限の上限を引き上げている(`RATE_LIMIT_FACTOR`。同じ接続元から、続けて実行するため。本番では 1 以外にできない)。

エンジンごとの差: Firefox・WebKit は、前面にない相手のページのタイマー・描画が、1 秒単位に間引かれる。そのため、2 人の画面を同時に動かすテストは、この 2 つで、待ち時間を長くしてある(`playwright.config.ts`)。通らないものを黙って飛ばすことはせず、除くときは、テストの中に理由を書く(`e2e/performance.spec.ts` は、前面の画面の遅さを測るため、Chromium だけ)。WebKit は、Windows の手元では遅く、不安定なことがある。確認は、Linux の CI で行う。

## リアルタイム(WebSocket)

Socket.IO(WebSocket のみ)で、サーバーから画面へ、変化を通知する(新着メッセージ・編集・削除・リアクション・スレッド・メンション・既読とミュートの同期・チャンネルやワークスペースの所属の変化・プロフィールの変更)。書き込みは、すべて REST で行い、WebSocket は通知専用(クライアントからのイベントは、無視する)。

- 接続時に、`Origin` と、セッションの Cookie を検証する。参加するルーム(ユーザー・ワークスペース・チャンネル)は、サーバーが、DB の所属から決める。キックやチャンネルの退出で、即時に外れる
- 1 ユーザー 10 接続まで(超えると、最も古い接続を切る)。パスワードの再設定では、そのユーザーの全接続を、切断する
- 切断中のイベントは、保証しない。接続のたびに(初回も)、REST で、一覧と数を取り直す
- リバースプロキシの背後に置くときは、`/socket.io` の WebSocket(Upgrade)を、通すようにする
- イベントの一覧と、ルームの設計は [docs/design.md](docs/design.md) の §6。実装は、`apps/server/src/realtime/`(サーバー)と `apps/web/src/chat/realtime.tsx`(画面)

## 画面(フロント)の起動

```sh
pnpm dev:web           # http://localhost:5173(サーバーを、先に起動しておく)
```

`/api` は、開発サーバーが、サーバー(既定は http://localhost:3000)へ中継する。ブラウザからは、画面と API が同じオリジンに見えるので、Cookie と `Origin` の検証が、そのまま通る(`.env` の `ALLOWED_ORIGIN` は、`http://localhost:5173` のままにする)。サーバーを別のポートで起動したときは、環境変数 `API_TARGET` で中継先を指定する。ポート 5173 が使用中のときは、別のポートに逃げず、エラーで止まる(`ALLOWED_ORIGIN` との食い違いを防ぐため)。

## 本番のビルドと起動

画面(`apps/web`)のビルドを、サーバーが、同じオリジンで配信する。リバースプロキシ(HTTPS)の背後で、サーバー 1 つを動かす。

```sh
pnpm install --frozen-lockfile
pnpm build           # 画面をビルドする(apps/web/dist)
pnpm db:migrate      # マイグレーションを適用する(DATABASE_URL の DB に)
pnpm start           # サーバーを起動する(NODE_ENV=production のとき、apps/web/dist を配信する)
```

- `/api`・`/socket.io`・`/health` 以外は、`dist` のファイルがあればそれを返し、なければ `index.html` を返す(画面のルーティング)。ハッシュつきのファイル(`/assets`)は 1 年キャッシュ、`index.html` は毎回確認させる。存在しない `/api` の経路は、404 の JSON
- `dist` がないと、起動時にエラーで止まる(先に `pnpm build`)。場所を変えるときは、`WEB_DIST_DIR`
- セキュリティヘッダ(CSP・HSTS など)は、サーバーが全応答に付ける([docs/security.md](docs/security.md))

### 本番の環境変数

| 名前 | 必須 | 内容 |
|---|---|---|
| `NODE_ENV` | 本番は `production` | `production` で、Cookie の Secure・HSTS・画面の配信が有効になる |
| `DATABASE_URL` | 本番で必須 | PostgreSQL 16 への接続文字列(例: `postgres://user:pass@host:5432/raisechat`) |
| `ALLOWED_ORIGIN` | 本番で必須 | 画面のオリジン(例: `https://chat.example.com`)。カンマ区切りで複数可。本番は https のみ(手元の確認用の localhost だけ http 可) |
| `STORAGE_DIR` | 本番で必須 | 添付・アバターの保存先(例: `/var/lib/raisechat/storage`)。書き込める場所にする。バックアップの対象 |
| `TRUSTED_PROXIES` | 任意 | 信頼するリバースプロキシのアドレス(カンマ区切り。CIDR 可)。プロキシの背後では必ず設定する(未設定だと、接続元がプロキシのアドレスになり、レート制限が全員で共有される) |
| `PORT` | 任意 | 待ち受けるポート(既定 3000) |
| `WEB_DIST_DIR` | 任意 | 画面のビルドの場所(既定 `apps/web/dist`) |
| `BACKUP_DIR`・`BACKUP_KEEP`・`PG_BIN_DIR`・`PG_DOCKER_CONTAINER` | 任意 | バックアップ用(次の「バックアップと復元」) |
| `REGISTER_RATE_LIMIT` | 任意 | 登録の上限(同じ接続元から 15 分あたり。既定 10)。E2E 用に引き上げるためのもので、本番では変えない |
| `RATE_LIMIT_FACTOR` | 任意 | ログイン・再設定・招待のレート制限の倍率(既定 1)。E2E 用。本番では 1 以外にすると、起動時にエラーになる |

必須のものが欠けている・不正なときは、起動時に、不足している名前を示すエラーで止まる(値は、エラーに出さない)。`.env` は、リポジトリの直下に置くと読み込まれる(環境変数が、優先)。

### 終了

`SIGTERM`(`SIGINT`)で、新しい接続を止め、処理中のリクエストを終え、WebSocket を閉じ、DB の接続を閉じてから、終了する(15 秒で終わらなければ、強制終了。終了コード 1)。プロセス管理(systemd・Docker など)の停止の猶予は、15 秒より長くする。

## Render へのデプロイ(無料プラン。講座・学習用)

設定は `render.yaml`(Blueprint)にまとめてある。Web Service 1 つと、PostgreSQL 1 つ(どちらも無料プラン)を、作る。

### 手順

1. Render にサインアップし、GitHub のこのリポジトリへのアクセスを許可する
2. ダッシュボードで「New +」→「Blueprint」→ このリポジトリを選ぶ(ブランチは `main`)
3. 入力を求められる `ALLOWED_ORIGIN` に、このサービスの URL を入れる: `https://raisechat.onrender.com`(サービス名が使用済みで、末尾に文字が付いたときは、画面に出た URL に、後で直す。`https://` から始め、末尾に `/` を付けない)
4. 「Apply」(作成)を押す。ビルドと、初回のデプロイが始まる(数分)。ログに `Your service is live` が出たら完了
5. 画面の URL(`https://<サービス名>.onrender.com`)を開く。登録して、ワークスペースを作る
6. `ALLOWED_ORIGIN` を直すときは、サービスの「Environment」で値を変えて保存する(自動で、再デプロイされる)

### 構成と、無料プランの制限

- ビルド: `pnpm install --frozen-lockfile --prod=false && pnpm build`。起動: `pnpm db:migrate && pnpm start`(起動のたびに、マイグレーションを適用する)
- **添付・アバター**: 無料の Web Service には永続ディスクがなく、再デプロイ・再起動・停止のあとで、消える(`STORAGE_DIR` は `/tmp` の下)。残したいときは、有料プランの Persistent Disk を付けて、`STORAGE_DIR` をそこに向ける
- **停止と再開**: 無料の Web Service は、しばらく使わないと止まる。次の最初のアクセスは、起動に 1 分ほどかかり、その間は WebSocket も切れる(つなぎ直しで、自動で戻る)
- **PostgreSQL**: 無料プランには、期限・容量の制限がある(期限が切れたら、作り直す)。DB のバックアップは、Render の機能(有料プラン)か、外部接続用の URL を使った `pnpm backup`(下の「バックアップと復元」)
- **インスタンスは 1 つ**: レート制限と WebSocket のルームが、メモリ上にあるため、台数は増やさない
- **TRUSTED_PROXIES**: Render のプロキシの背後に置くため、プライベートのアドレス範囲を、信頼する設定にしてある。接続元のアドレスが、レート制限に正しく使われているかは、ログの `remoteAddress`(リクエストのログ)で確認できる。全員が同じアドレスに見えるときは、その範囲を、`TRUSTED_PROXIES` に加える

## バックアップと復元

保存するもの: **DB**(PostgreSQL)と、**添付の実体**(`STORAGE_DIR`)。どちらも、一緒に戻せる組で持つ。

### DB のバックアップ(`pg_dump`)

```sh
pnpm backup            # DATABASE_URL の DB を、BACKUP_DIR(既定 ./backups)に、ダンプする
```

- 出力: `raisechat-YYYYMMDD-HHMMSS.dump`(UTC。`pg_dump` のカスタム形式。圧縮つき)。書き込み中は別の名前で書き、終わってから改名する(失敗しても、壊れたファイルが残らない)
- 世代: 新しい順に `BACKUP_KEEP` 個(既定 7)を残し、古いものを消す。1 日 1 回なら、7 日分
- 必要なもの: `pg_dump`・`pg_restore`(PostgreSQL のクライアント。**サーバーと同じバージョン(16)**を使う。新しいバージョンのダンプは、古いサーバーに戻せない)。複数のバージョンが入っているときは、`PG_BIN_DIR`(例: `/usr/lib/postgresql/16/bin`)で、ディレクトリを指定する。ないときは、動いている PostgreSQL のコンテナ(名前に `postgres` を含むもの。または `PG_DOCKER_CONTAINER`)の中のものを使う
- 定期実行の例(cron。毎日 3:00): `0 3 * * * cd /srv/raisechat && DATABASE_URL=... BACKUP_DIR=/var/backups/raisechat pnpm backup`
- 保存先は、DB とは別のディスク・別のマシンにする(同じディスクだと、ディスクの故障で、両方失う)

### 添付の実体のバックアップ(`STORAGE_DIR`)

DB のバックアップを取った**あとに**、`STORAGE_DIR` を丸ごとコピーする。

```sh
rsync -a --delete "$STORAGE_DIR"/ /var/backups/raisechat/storage/    # または: tar czf storage-YYYYMMDD.tar.gz -C "$STORAGE_DIR" .
```

- 順序の理由: DB のあとに取ると、コピーには、ダンプより新しいファイル(DB に行がない)が含まれるだけで、害はない。逆の順だと、DB に行があるのに、ファイルがない状態が、起こりうる
- 世代: DB のダンプと同じ世代で、日付ごとに別のディレクトリ(または別の tar)に取り、`BACKUP_KEEP` 個を超えたものを消す

### 復元

```sh
# 1. 復元先の DB を、空の状態で用意する(新しいサーバー・新しい DB)
createdb -h <host> -U <user> raisechat
# 2. DB を戻す
DATABASE_URL=postgres://user:pass@host:5432/raisechat pnpm restore ./backups/raisechat-20260101-030000.dump
# 3. 添付を戻す(DB と同じ日付のもの)
rsync -a /var/backups/raisechat/storage/ "$STORAGE_DIR"/
# 4. サーバーを起動し、ログインできること・添付が開けることを確認する
```

- すでにデータがある DB に、上書きして戻すときは、`pnpm restore <ファイル> --clean`(既存のオブジェクトを消してから戻す。元に戻せないので、先に、いまの状態のバックアップを取る)。`--clean` なしで、データがある DB に戻そうとすると、失敗する(混ざらない)
- 復元は、途中で失敗したら、そこで止まる(中途半端な状態を、成功にしない)
- 復元したあとの確認は、`pnpm db:migrate`(適用済みのものは、飛ばされる)と、ログインと添付の表示
- バックアップから戻る往復は、結合テスト(`apps/server/src/ops/backup.test.ts`)が、毎回、確かめている
