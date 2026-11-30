# RaiseChat 受入基準の対応表

要件定義書(`docs/requirements.md`)の全 FR(優先度 M と S)と、§5 の非機能要件について、**受入基準と、それを確かめるテストの対応**を示す(設計書 §13 T46)。

## 読み方

- 1 行が、1 つの基準。右の列に、確かめるテストを、`ファイルのパス` と 「テスト名(の一部)」 の組で書く。
- テスト名は、`it` / `test` / `describe` の名前の一部。ファイルを開いて、名前で探せる(例: `grep -n "テスト名の一部" ファイル`)。
- 種類: **サーバー**(`apps/server/src/**/*.test.ts`。実 DB に対する結合テスト)、**画面**(`apps/web/src/**/*.test.{ts,tsx}`。部品・数の管理の単体テスト)、**共通**(`packages/shared`)、**E2E**(`e2e/*.spec.ts`。Playwright で、2 人の画面を、3 つのエンジンで動かす)。
- この表は、**`apps/server/src/acceptance.test.ts` が、機械的に検査する**。FR を要件定義書から取り、(1) 全 FR が表にあり、(2) 全基準に、少なくとも 1 つのテストがあり、(3) 書かれたファイルと名前が、実在する、ことを確かめる。テストの名前を変えたら、この表も直す(直さないと、テストが失敗する)。
- 全体の実行: `pnpm test`(サーバー・画面・共通)、`pnpm test:e2e`(E2E。3 つのエンジン)。CI(`.github/workflows/ci.yml`)が、lint・型・テスト・E2E・依存の監査を、すべて実行する。

## 1. 認証・ユーザー管理

### FR-001 新規登録(M)

| 基準                                                                   | 確かめるテスト                                                                                                                                                                                                           |
| ---------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| ユーザー名+パスワードで登録できる(登録後は、そのままログイン状態)   | `apps/server/src/routes/auth.test.ts`「登録でき、そのままログイン状態になる」<br>`e2e/auth.spec.ts`「登録 → リカバリーコードの確認」                                                                                      |
| メール認証は行わない(入力はユーザー名とパスワードだけ)               | `packages/shared/src/auth.test.ts`「ユーザー名とパスワードの両方を検証する」<br>`apps/server/src/routes/auth.test.ts`「本文がない・型が違う場合は 400」                                                                    |
| ユーザー名はサービス全体で一意(大文字小文字を区別しない。同時登録も) | `apps/server/src/routes/auth.test.ts`「ユーザー名は、大文字小文字を区別せず一意(409)」<br>`apps/server/src/routes/auth.test.ts`「同じユーザー名を同時に登録しても、1 件だけ成功する」<br>`apps/server/src/db/schema.test.ts`「ユーザー名は、大文字小文字を区別せず一意」 |
| パスワードは 8 文字以上(コードポイント数。境界)                      | `apps/server/src/routes/auth.test.ts`「パスワードは、コードポイント数で 8〜128 文字」<br>`packages/shared/src/auth.test.ts`「8 文字ちょうどは有効、7 文字は無効」                                                          |
| 登録直後にリカバリーコードを一度だけ表示する                           | `apps/server/src/routes/auth.test.ts`「登録の応答にだけ含まれ」<br>`apps/web/src/auth/guards.test.tsx`「登録の直後(リカバリーコードの保存の確認が、まだ)」<br>`e2e/auth.spec.ts`「登録 → リカバリーコードの確認」           |
| リカバリーコード・パスワードは、ハッシュで保存する(平文を残さない)   | `apps/server/src/routes/auth.test.ts`「パスワードとリカバリーコードは、argon2id のハッシュで保存され」<br>`apps/server/src/routes/auth.test.ts`「DB のどの列にも、パスワードとリカバリーコードの平文は含まれない」        |

### FR-002 ログイン(M)

| 基準                                                                 | 確かめるテスト                                                                                                                                                                  |
| -------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 登録済みのユーザー名+パスワードでログインできる                     | `apps/server/src/routes/login.test.ts`「正しいユーザー名とパスワードで、ログインでき」<br>`e2e/auth.spec.ts`「再ログイン」                                                      |
| 誤りは、理由を特定しない文言でエラーにする(パスワード違い・不存在) | `apps/server/src/routes/login.test.ts`「パスワードが違う場合と、ユーザーが存在しない場合は、まったく同じ応答(401)」<br>`apps/server/src/routes/login.test.ts`「ハッシュの検証は、ユーザーの有無によらず、1 回だけ行われる」 |

### FR-003 ログアウト(M)

| 基準                                                        | 確かめるテスト                                                                                                                                                                              |
| ----------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| ログアウト後、認証必須のページ・API に、アクセスできない    | `apps/server/src/routes/login.test.ts`「現在のセッションを削除し、Cookie を消す(204)。その後、同じ Cookie では 401」<br>`apps/web/src/auth/guards.test.tsx`「未ログイン(401)なら、/login へ移る」 |
| ログアウトしたセッションの WebSocket も切れる(他の端末は残る) | `apps/server/src/realtime/realtime.test.ts`「そのセッションのソケットだけが切断され」<br>`apps/server/src/routes/login.test.ts`「他のセッション(別の端末)は、そのまま有効」                    |

### FR-004 プロフィール設定(M)

| 基準                                                                     | 確かめるテスト                                                                                                                                                                                                                                           |
| ------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 表示名・ステータスを変更できる                                           | `apps/server/src/routes/profile.test.ts`「表示名とステータスを変更でき、保存される」<br>`apps/server/src/routes/profile.test.ts`「表示名は 1〜50 文字、ステータスは 100 文字まで」<br>`e2e/auth.spec.ts`「プロフィール変更」                                  |
| アバター画像を変更できる(2MB まで。ちょうど 2MB は可、+1 バイトは 413) | `apps/server/src/routes/profile.test.ts`「ちょうど 2MB は許可し、1 バイトでも超えたら 413」<br>`apps/server/src/routes/profile.test.ts`「差し替えると、旧ファイルが削除キューに積まれ」                                                                       |
| 形式は jpg/png/gif/webp。内容(マジックバイト)で判定する                | `apps/server/src/routes/profile.test.ts`「拡張子や Content-Type を偽っても、内容で判定する」<br>`apps/server/src/routes/profile.test.ts`「SVG は、拡張子・Content-Type が何であっても、拒否する」<br>`apps/server/src/storage/image-type.test.ts`「detectImageType(内容で判定する)」 |
| 変更が、他ユーザーの画面に反映される                                     | `apps/server/src/realtime/realtime.test.ts`「表示名・ステータスの変更が、所属する全ワークスペースのメンバーに届く」<br>`apps/server/src/realtime/realtime.test.ts`「アバターの差し替えも、版つきの avatarUrl で届く」<br>`apps/web/src/chat/realtime.test.ts`「user:updated: キャッシュ中のメッセージの投稿者の表示名を更新する」 |
| 他のユーザーのアバターは、共通のワークスペースがなければ見えない       | `apps/server/src/routes/workspaces.test.ts`「共通のワークスペースがなければ 404」<br>`apps/server/src/routes/profile.test.ts`「共通のワークスペースのない他のユーザーのアバターは、存在しても 404」                                                           |

### FR-005 パスワードの再設定(S)

| 基準                                                                                  | 確かめるテスト                                                                                                                                                                                                  |
| ------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| ユーザー名とリカバリーコードで、パスワードを再設定できる(新パスワードで入れる)      | `apps/server/src/routes/recover.test.ts`「正しいコードで再設定でき、新しいパスワードでログインでき」<br>`e2e/recover.spec.ts`「リカバリーコードで、パスワードを再設定できる」                                    |
| コードは 128 ビット以上のランダム値で、パスワードと同じアルゴリズムでハッシュ保存する | `apps/server/src/auth/tokens.test.ts`「28 文字を、4 文字ずつ、ハイフンで区切る(140 ビット」<br>`apps/server/src/auth/tokens.test.ts`「32 種類の文字が、ほぼ均等に出る」<br>`apps/server/src/routes/auth.test.ts`「パスワードとリカバリーコードは、argon2id のハッシュで保存され」 |
| 存在しないユーザー名でも、誤ったコードと同じ文言・同等の処理時間で拒否する           | `apps/server/src/routes/recover.test.ts`「誤ったコードと、存在しないユーザー名は、まったく同じ応答」<br>`apps/server/src/routes/recover.test.ts`「存在しないユーザーへの試行も、実際に時間がかかる」             |
| レート制限: 同一 IP+ユーザー名で 15 分に 5 回、同一 IP 全体で 30 回。第三者にロックされない | `apps/server/src/routes/recover.test.ts`「同じ接続元とユーザー名の組で、5 回失敗すると、6 回目は 429」<br>`apps/server/src/routes/recover.test.ts`「制限は、組ごと: 別の接続元からは」<br>`apps/server/src/routes/recover.test.ts`「同じ接続元からは、ユーザー名を変えても、15 分に 30 回まで」 |
| 再設定すると、全セッションが失効し(WebSocket も切断)、新しいコードを一度だけ返す     | `apps/server/src/routes/recover.test.ts`「全セッション(複数の端末)が失効し」<br>`apps/server/src/routes/recover.test.ts`「再設定すると、そのユーザーの全ソケットが切断され」<br>`apps/server/src/routes/recover.test.ts`「新しいリカバリーコードが返り、古いコードは、再設定のあと使えない」<br>`e2e/recover.spec.ts`「ほかの端末のセッションは、リ」 |
| 同じコードでの同時の再設定は、片方だけが成功する                                     | `apps/server/src/routes/recover.test.ts`「同時に、同じコードで 2 回再設定しても、片方だけが成功する」                                                                                                           |
| 画面: ログイン画面から再設定でき、新しいコードは保存されず、保存の確認の後にログインへ進む | `apps/web/src/pages/RecoverPage.test.tsx`「新しいコードを、一度だけ表示する」<br>`apps/web/src/pages/RecoverPage.test.tsx`「コードは、ブラウザの保存領域(localStorage・sessionStorage)に、書かれない」<br>`e2e/recover.spec.ts`「再設定の画面は、リロードすると、新しいコードが消える」 |

## 2. メッセージング

### FR-101 チャンネル内テキストチャット(M)

| 基準                                                         | 確かめるテスト                                                                                                                                                                                  |
| ------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 参加チャンネルに投稿できる(参加者だけ。非参加は 404)         | `apps/server/src/routes/messages.test.ts`「参加者は投稿できる(201)」<br>`apps/server/src/routes/messages.test.ts`「参加者でなければ、パブリックでも、プライベートでも、他のワークスペースでも」 |
| 他の参加者に、即時に表示される(リロードなし。参加者だけに届く) | `apps/server/src/realtime/realtime.test.ts`「チャンネルの参加者だけに届く。ペイロードは REST の応答と同じ」<br>`e2e/chat.spec.ts`「リロードなしに、投稿・チャンネルの作成・招待・参加が、相手の画面に反映される」 |
| 投稿から他クライアントへの表示は、通常 1 秒以内               | `e2e/performance.spec.ts`「投稿から相手の画面に表示されるまで、通常 1 秒以内」<br>`e2e/chat.spec.ts`「リロードなしに、投稿・チャンネルの作成・招待・参加が、相手の画面に反映される」                |
| 本文は 1〜4000 文字・入力のまま保存(境界)                   | `apps/server/src/routes/messages.test.ts`「本文は、コードポイント数で 1〜4000 文字」<br>`apps/server/src/routes/messages.test.ts`「本文は、入力されたまま保存する」                             |
| 履歴は、新しい順に 50 件ずつ取得できる                       | `apps/server/src/routes/messages.test.ts`「50 件ずつ。cursor で次のページ」<br>`apps/server/src/routes/messages.test.ts`「境界: ちょうど 50 件なら、次のページなし」                             |
| 画面から送信できる(Enter・Shift+Enter・変換中)               | `apps/web/src/chat/MessageComposer.test.tsx`「Enter で送信し、成功したら入力欄を空にする」<br>`apps/web/src/pages/ChannelPage.test.tsx`「投稿すると、本文のまま送り」                           |

### FR-102 ダイレクトメッセージ(M)

| 基準                                                          | 確かめるテスト                                                                                                                                                              |
| ------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| ユーザー間で会話できる(投稿・編集・返信・リアクション・削除) | `apps/server/src/routes/dm.test.ts`「投稿・編集・スレッド返信・リアクション・削除が、チャンネルと同じ規則で動く」<br>`e2e/dm-mention.spec.ts`「DM の作成と送受信が、リロードなしに反映される」 |
| 同一ワークスペース内の 1 対 1 のみ(自分自身・他ワークスペース・kicked は不可)  | `apps/server/src/routes/dm.test.ts`「相手の検証: 自分自身・他のワークスペースのユーザー・kicked」<br>`apps/server/src/routes/dm.test.ts`「別のワークスペースでは、同じ 2 人でも、別の DM になる」<br>`apps/server/src/routes/dm.test.ts`「同時に作っても 1 つになる」 |
| 参加者以外は、見られない・操作できない(オーナーを含む)       | `apps/server/src/routes/dm.test.ts`「参加者以外(ワークスペースのオーナーを含む)は、見られず、操作できず、404」                                                              |
| 画面から DM を始められる                                      | `apps/web/src/pages/ChannelPage.test.tsx`「DM を始める: 自分以外のメンバーから選ぶと、DM を作って開く」                                                                      |

### FR-103 メッセージ編集(M)

| 基準                                         | 確かめるテスト                                                                                                                                                                                  |
| -------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 自分のメッセージを編集できる(他人のは不可)   | `apps/server/src/routes/messages-edit.test.ts`「投稿者は編集できる。本文と「編集済み」の日時が変わり」<br>`apps/server/src/routes/messages-edit.test.ts`「他の参加者は 403。本文は変わらない」 |
| 「編集済み」と表示される(他の画面にも反映)  | `apps/web/src/pages/ChannelPage.test.tsx`「編集: 入力欄に本文を戻して保存すると」<br>`apps/server/src/routes/messages-edit.test.ts`「編集: 参加者に message:updated が届く」<br>`e2e/messages.spec.ts`「編集・削除が、相手の画面に、リロードなしで反映される」 |
| 画面の編集欄の操作(保存・キャンセル・失敗)  | `apps/web/src/chat/MessageEditor.test.tsx`「Escape とキャンセルボタンで、キャンセルする」<br>`apps/web/src/chat/MessageEditor.test.tsx`「失敗したら、入力を残して、エラーを示す」             |

### FR-104 メッセージ削除(M)

| 基準                                                                                | 確かめるテスト                                                                                                                                                                                                  |
| ----------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 自分のメッセージを削除でき、本文は破棄され、他ユーザーの画面・API 応答から除外される | `apps/server/src/routes/messages-edit.test.ts`「投稿者は削除できる(204)。本文は破棄され(null)」<br>`apps/server/src/routes/messages-edit.test.ts`「削除: message:deleted(ID・チャンネル ID・返信数だけ。本文を含まない)が届く」 |
| 検索結果に出ない                                                                    | `apps/server/src/routes/search.test.ts`「削除済みはヒットしない」<br>`apps/server/src/routes/search.test.ts`「DB に直接作った、削除済みの行は、ヒットしない」                                                    |
| リアクション・メンションも無効になる                                                | `apps/server/src/routes/reactions.test.ts`「メッセージを削除すると、リアクションも無効になる」<br>`apps/server/src/routes/mentions.test.ts`「メッセージの削除で、メンションが消え」                              |
| スレッドの親が削除済みなら「削除されました」表示になり、返信は残る                  | `apps/server/src/routes/messages-edit.test.ts`「削除済みの親は、返信が残っていれば、本文・投稿者を含まない形で」<br>`apps/web/src/pages/ChannelPage.test.tsx`「削除済みの親は、本文・投稿者を出さず」             |
| 添付は、取得を即時に不可(404)にし、Attachment 行を物理削除する                    | `apps/server/src/routes/attachment-files.test.ts`「メッセージを削除すると、添付は、すぐに 404 になる」<br>`apps/server/src/routes/attachments.test.ts`「メッセージを削除すると、添付の行が消え」                  |
| 同じトランザクションで削除キューに登録し、実体は非同期に削除する。失敗しても再試行できる | `apps/server/src/routes/attachments.test.ts`「実体の削除に失敗しても、キューの行が残り、次の実行で再試行される」<br>`apps/server/src/storage/deletion-queue.test.ts`「失敗した行は、次の回に再試行され、成功したら完了する」 |
| 削除は確認してから行う(画面)                                                        | `apps/web/src/pages/ChannelPage.test.tsx`「削除は、確認してから行う。キャンセルなら、何も起きない」                                                                                                             |

### FR-105 スレッド返信(M)

| 基準                                                         | 確かめるテスト                                                                                                                                                                  |
| ------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| メッセージに、スレッドで返信できる(返信は 1 段だけ)         | `apps/server/src/routes/threads.test.ts`「参加者は返信できる(201)」<br>`apps/server/src/routes/threads.test.ts`「返信への返信は 400(返信は、1 段だけ)」                           |
| 親メッセージに、返信数が表示される(一覧に返信は出ない)       | `apps/server/src/routes/threads.test.ts`「返信数が増え、親の一覧の応答に反映される」<br>`apps/web/src/pages/ChannelPage.test.tsx`「編集されたメッセージには「編集済み」、返信があれば返信数を表示する」 |
| 親が削除された場合は「削除されました」と表示し、返信は残る   | `apps/server/src/routes/threads.test.ts`「親が削除済みでも、返信は読める」<br>`apps/web/src/pages/ChannelPage.test.tsx`「親が削除済みなら、「削除されました」と表示して、返信は残る」 |
| 返信が、相手の画面に、リロードなしに反映される               | `apps/server/src/routes/threads.test.ts`「参加者に、返信と、親の返信数(この返信を含む)が届く」<br>`e2e/threads.spec.ts`「スレッドの返信とリアクションが、リロードなしに反映される」 |

### FR-106 マークダウン記法(M)

| 基準                                                                     | 確かめるテスト                                                                                                                                                                      |
| ------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 太字・斜体・取り消し線・コード(インライン/ブロック)・リスト・引用・リンクが整形される | `apps/web/src/chat/Markdown.test.tsx`「太字・斜体・取り消し線・インラインコード」<br>`apps/web/src/chat/Markdown.test.tsx`「コードブロック」<br>`apps/web/src/chat/Markdown.test.tsx`「リスト(箇条書き・番号つき)と引用」<br>`apps/web/src/chat/Markdown.test.tsx`「リンクは、新しいタブで、noopener noreferrer つきで開く」 |
| HTML は無害化する(生の HTML・危険なリンク・画像を、実行・読み込みしない) | `apps/web/src/chat/Markdown.test.tsx`「生の HTML は描画しない」<br>`apps/web/src/chat/Markdown.test.tsx`「画像は読み込まない」<br>`apps/web/src/chat/xss-paths.test.tsx`「Markdown のリンク・画像の、危険な形も」<br>`e2e/messages.spec.ts`「マークダウンの整形・XSS の無害化」 |

### FR-107 ファイル添付(画像・動画)(M)

| 基準                                                                                   | 確かめるテスト                                                                                                                                                                                                            |
| -------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 画像・動画を添付でき、メッセージ内でプレビュー・再生できる                             | `apps/server/src/routes/attachments.test.ts`「画像と動画を添付できる」<br>`apps/web/src/chat/Attachments.test.tsx`「画像はプレビュー(同じオリジンの URL)、動画は再生できる」<br>`e2e/attachments.spec.ts`「画像と動画の添付が、リロードなしに、相手の画面で表示・再生でき」 |
| 上限: 画像 10MB・動画 50MB・1 投稿 5 ファイル。上限ちょうどは通り、+1 は拒否する       | `apps/server/src/routes/attachments.test.ts`「画像: ちょうど 10MB は通り、10MB + 1 バイトは 413」<br>`apps/server/src/routes/attachments.test.ts`「動画: ちょうど 50MB は通り、50MB + 1 バイトは 413」<br>`apps/server/src/routes/attachments.test.ts`「5 ファイルは通り、6 ファイルは 400」 |
| 形式は jpg/png/gif/webp、mp4/webm。拡張子や Content-Type ではなく、内容(マジックバイト)で判定する | `apps/server/src/routes/attachments.test.ts`「形式は、拡張子や Content-Type ではなく、内容で判定する」<br>`apps/server/src/storage/media-type.test.ts`「MP4(ftyp と、許す major brand)・WebM(EBML と、DocType webm)を判定する」<br>`apps/server/src/storage/media-type.test.ts`「SVG・HTML・テキストは、拒否する」 |
| 1 つでも不正なら、投稿全体を拒否し、何も残さない                                       | `apps/server/src/routes/attachments.test.ts`「1 つでも不正なら、投稿全体を拒否し、何も残さない」                                                                                                                         |
| クライアント側でも、事前に確認してエラーを表示する(それだけには頼らない)               | `apps/web/src/chat/attachment-rules.test.ts`「サイズの上限: 画像は 10MB まで、動画は 50MB まで」<br>`apps/web/src/chat/MessageComposer.attachments.test.tsx`「許可形式でない・上限を超えるファイルは、加えず、理由を示す」 |
| 配信時は nosniff を付け、許可形式以外を返さない。認可つき(参加者だけ)                 | `apps/server/src/routes/attachment-files.test.ts`「参加者は取得できる。内容・Content-Type・Content-Length・nosniff」<br>`apps/server/src/routes/attachment-files.test.ts`「許可形式でない MIME の行・ストレージに実体がない場合は、500 ではなく 404」<br>`apps/server/src/routes/attachment-files.test.ts`「参加者でない人(同じワークスペース・別のワークスペース)は 404」 |

### FR-108 絵文字リアクション(M)

| 基準                                                         | 確かめるテスト                                                                                                                                                              |
| ------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 絵文字を付与できる(絵文字以外は 400。1 メッセージ 20 種類まで) | `apps/server/src/routes/reactions.test.ts`「付与できる(200)」<br>`apps/server/src/routes/reactions.test.ts`「絵文字でないもの(文字・複数・記号・HTML・長すぎる)は 400」<br>`apps/server/src/routes/reactions.test.ts`「1 つのメッセージに付けられる絵文字は、20 種類まで」 |
| 解除もできる(自分のものだけ)                                 | `apps/server/src/routes/reactions.test.ts`「自分のリアクションだけを外す。他の人のものは、残る」                                                                            |
| 付与者と件数が表示される                                     | `apps/web/src/chat/ReactionBar.test.tsx`「絵文字ごとの件数と、付けた人(title)を表示し」<br>`apps/server/src/routes/reactions.test.ts`「一覧・編集の応答に、絵文字ごとの件数と付けた人が」<br>`e2e/threads.spec.ts`「スレッドの返信とリアクションが、リロードなしに反映される」 |

### FR-109 メンション(M)

| 基準                                                                               | 確かめるテスト                                                                                                                                                                                      |
| ---------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| メッセージ内で @ユーザー名 を指定できる(大文字小文字を区別しない。コード内は対象外) | `packages/shared/src/mention.test.ts`「アットマークとユーザー名を取り出す」<br>`apps/server/src/routes/mentions.test.ts`「参加者だけが登録される」<br>`apps/server/src/routes/mentions.test.ts`「コードのブロック・インラインコードの中は、対象外」 |
| 入力中に候補が補完される(候補は、そのチャンネルの参加者に限る)                     | `apps/web/src/chat/MessageComposer.mention.test.tsx`「アットマークの後ろで、候補を出す」<br>`apps/server/src/routes/channels.test.ts`「q で、ユーザー名・表示名の前方一致」<br>`e2e/dm-mention.spec.ts`「メンションの補完と強調」 |
| 表示は強調される                                                                   | `apps/web/src/chat/Markdown.test.tsx`「有効なメンションだけを強調する」<br>`apps/web/src/chat/mention-text.test.ts`「有効なメンションだけを、強調の部品に分ける」                                  |
| プライベートで非参加者をメンションしても、通知されず、アクセス権も付与されない     | `apps/server/src/routes/mentions.test.ts`「プライベートで、非参加者をメンションしても、登録・通知されず、チャンネルにも入れない」<br>`apps/server/src/routes/mentions.test.ts`「参加者でない人をメンションしても、誰にも届かない」 |

### FR-110 メッセージ検索(M)

| 基準                                                                           | 確かめるテスト                                                                                                                                                                                           |
| ------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 結果は、自分が閲覧権限を持つチャンネル・DM のメッセージに限る                 | `apps/server/src/routes/search.test.ts`「権限外は入らない: 非参加のプライベート・非参加のパブリック・他人の DM・他のワークスペース」<br>`apps/server/src/routes/search.test.ts`「チャンネルを退出すると、そのチャンネルのメッセージは、結果に入らなくなる」 |
| 日本語で 2 文字の語でもヒットする。検索語は 2 文字以上(1 文字以下は案内)       | `apps/server/src/routes/search.test.ts`「日本語の 2 文字の語・大文字小文字を区別しない」<br>`apps/server/src/routes/search.test.ts`「検索語が 1 文字以下・空・空白だけ・指定なしは 400」<br>`apps/web/src/pages/SearchPage.test.tsx`「1 文字以下・空は、検索せず」 |
| 削除済みメッセージはヒットしない                                               | `apps/server/src/routes/search.test.ts`「削除済みはヒットしない」<br>`e2e/search.spec.ts`「削除すると見つからなくなる」                                                                                   |
| バックスラッシュ・%・_ を含む語も、文字どおりに検索できる                       | `apps/server/src/routes/search.test.ts`「バックスラッシュ → パーセント → アンダースコアの順に、エスケープする」<br>`apps/server/src/routes/search.test.ts`「を含む語は、文字どおりに検索される」<br>`apps/web/src/search/excerpt.test.ts`「特殊文字(% _」 |
| 結果は新しい順に 50 件ずつ取得する                                             | `apps/server/src/routes/search.test.ts`「50 件ずつ、cursor でページングできる」<br>`apps/web/src/pages/SearchPage.test.tsx`「次のページがあれば、「さらに読み込む」で cursor を渡して続きを取り」        |

## 3. ワークスペース・チャンネル管理

### FR-201 ワークスペース作成(M)

| 基準                                                     | 確かめるテスト                                                                                                                                                       |
| -------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 名前を指定して作成でき、作成者がオーナーになる           | `apps/server/src/routes/workspaces.test.ts`「作成すると 201。作成者がオーナーになる」<br>`apps/web/src/pages/WorkspaceSwitcher.test.tsx`「作成すると、そのワークスペースへ移る」 |
| 初期チャンネル(general)が作られる(作成の途中で失敗したら、何も残らない) | `apps/server/src/routes/workspaces.test.ts`「既定チャンネル general(パブリック・退出不可の印つき)が作られ」<br>`apps/server/src/routes/workspaces.test.ts`「途中で失敗したら、ワークスペースも、メンバーも、チャンネルも、残らない」 |

### FR-202 チャンネル作成(M)

| 基準                                                         | 確かめるテスト                                                                                                                                                  |
| ------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 名前と種別(パブリック/プライベート)を指定して作成できる     | `apps/server/src/routes/channels.test.ts`「作成すると 201。作成者は参加者になる」<br>`apps/server/src/routes/channels.test.ts`「メンバーも作成できる(パブリック・プライベートとも)」 |
| 同一ワークスペース内で名前は一意(同時の作成でも)             | `apps/server/src/routes/channels.test.ts`「名前は、同一ワークスペース内で一意」<br>`apps/server/src/routes/channels.test.ts`「同じ名前を同時に作ると、1 件だけ成功し、残りは 409」 |

### FR-203 パブリックチャンネル参加(M)

| 基準                                                         | 確かめるテスト                                                                                                                                                                  |
| ------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| メンバーは、一覧から自由に参加・退出できる                   | `apps/server/src/routes/channels.test.ts`「パブリックチャンネルに参加できる。参加済みなら、何度でも成功」<br>`apps/server/src/routes/channels.test.ts`「退出できる(204)。退出後は参加者でなく、パブリックなら、また参加できる」<br>`apps/server/src/routes/channels.test.ts`「joinable=1 は、未参加のパブリックチャンネルだけ」 |
| general は、退出・削除できない                               | `apps/server/src/routes/channels.test.ts`「既定チャンネル(general)と DM は 400」<br>`apps/server/src/routes/channel-delete.test.ts`「(4) 既定チャンネルは 400」<br>`apps/web/src/pages/ChannelPage.test.tsx`「既定のチャンネル(general)には、退出のボタンがない」 |

### FR-204 プライベートチャンネル招待(M)

| 基準                                                                                         | 確かめるテスト                                                                                                                                                                                          |
| -------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 招待された人のみ参加できる                                                                   | `apps/server/src/routes/channels.test.ts`「(9) 作成者は、同じワークスペースのメンバーを招待できる(204)」<br>`apps/server/src/routes/messages.test.ts`「参加者でなければ、パブリックでも、プライベートでも」 |
| 非参加者には、一覧・検索結果に現れない(オーナーは、チャンネル管理の一覧で名前だけ見られる)   | `apps/server/src/routes/channels.test.ts`「参加しているチャンネルだけを返す」<br>`apps/server/src/routes/channels.test.ts`「オーナーは、プライベートを含む全チャンネルを、名前だけ(内容なし)で見られる」<br>`apps/server/src/routes/search.test.ts`「権限外は入らない」 |
| 招待できるのは、作成者とオーナーだけ(作成者は、参加している間だけ)                           | `apps/server/src/routes/channels.test.ts`「(5) 作成者でもオーナーでもない参加者は 403」<br>`apps/server/src/routes/channels.test.ts`「(6) 作成者は、退出すると、招待できなくなる(404)」                  |
| オーナーは、参加者でなくても招待できるが、自分自身は追加できない                             | `apps/server/src/routes/channels.test.ts`「(9) オーナーは、参加者でなくても、プライベートに他のユーザーを招待できる」<br>`apps/server/src/routes/channels.test.ts`「(7) オーナーは、参加者でなければ、自分自身を追加できない(403)」 |
| 対象は、同じワークスペースの active なメンバーだけ(kicked・他ワークスペースは不可)         | `apps/server/src/routes/channels.test.ts`「(8) 対象が、同じワークスペースの active メンバーでなければ 400」                                                                                              |
| 退出した人は、再度招待できる。参加者はいつでも退出できる                                     | `apps/server/src/routes/channels.test.ts`「(9) すでに参加している人の招待は成功(冪等)。退出した人は、再度招待できる」<br>`apps/server/src/routes/channels.test.ts`「プライベートからも退出できる」        |

### FR-206 複数ワークスペースへの所属と切り替え(M)

| 基準                                                                 | 確かめるテスト                                                                                                                                                     |
| -------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 1 人のユーザーが複数のワークスペースに所属でき、切り替えられる       | `apps/server/src/routes/workspaces.test.ts`「自分が active に所属しているものだけを、古い順に返す」<br>`apps/web/src/pages/WorkspaceSwitcher.test.tsx`「リンクで切り替えると、そのワークスペースの内容に変わる」 |
| 切り替え後は、そのワークスペースで参加しているチャンネルだけが見える | `apps/server/src/routes/channels.test.ts`「参加しているチャンネルだけを返す」<br>`apps/server/src/routes/unread.test.ts`「別のワークスペースの数は、混ざらない」 |
| プロフィールは、全ワークスペースで共通                               | `apps/server/src/realtime/realtime.test.ts`「表示名・ステータスの変更が、所属する全ワークスペースのメンバーに届く」                                                |

### FR-207 ワークスペース横断のバッジ(M)

| 基準                                                                                   | 確かめるテスト                                                                                                                                                                               |
| -------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 表示中でないワークスペースの、メンション数と、未読の有無(ドット)をバッジで出す         | `apps/web/src/pages/WorkspaceBadges.test.tsx`「表示中でないワークスペースに、メンション数のバッジを出す」<br>`apps/web/src/pages/WorkspaceBadges.test.tsx`「メンションがなくて、未読だけなら、ドット」<br>`e2e/badges.spec.ts`「切り替えのバッジが出て、開くと消える」 |
| 他のワークスペースの数が混ざらない。自分の投稿・削除済みは数えない                     | `apps/server/src/routes/workspace-badges.test.ts`「他のワークスペースの未読・メンションが、それぞれのワークスペースの数に入り、混ざらない」<br>`apps/server/src/routes/workspace-badges.test.ts`「自分の投稿は、未読にしない」 |
| ミュートしたチャンネルの未読は含めない(メンションは含める)                             | `apps/server/src/routes/mute.test.ts`「ミュート中のチャンネルの、未読のメッセージは、hasUnread に含まれない」<br>`apps/server/src/routes/mute.test.ts`「メンション数は、ミュート中も含まれる」 |
| kicked のワークスペースは集計しない。active に所属するものだけを返し、権限を確認する   | `apps/server/src/routes/workspace-badges.test.ts`「kicked のワークスペースは、一覧にも、集計にも、入らない」<br>`apps/server/src/routes/workspace-badges.test.ts`「所属していないワークスペースの情報は、含まれない」 |
| イベントで、画面の数が更新される                                                       | `apps/web/src/chat/realtime-unread.test.ts`「他のワークスペースのチャンネルへの、他の人の投稿で、そのワークスペースが、未読ありになる」<br>`apps/web/src/chat/unread-cache.test.ts`「他の人のメッセージで、そのワークスペースを、未読ありにする」 |

## 4. 管理者権限(オーナー)

### FR-301 ユーザー(友人)の招待(M)

| 基準                                                                                   | 確かめるテスト                                                                                                                                                                               |
| -------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 期限付き招待リンク。有効期限(1・7・30 日。既定 7 日)と使用回数(1・10・無制限。既定 10 回) | `apps/server/src/routes/invitations.test.ts`「既定は、7 日・10 回」<br>`apps/server/src/routes/invitations.test.ts`「有効期限(1・7・30 日)と使用回数(1・10・無制限)を選べる」             |
| オーナーが発行・無効化できる(メンバーは不可)                                           | `apps/server/src/routes/invitations.test.ts`「オーナーだけ。メンバーは 403」<br>`apps/server/src/routes/invitations.test.ts`「取り消すと(204)、受諾できない」                                |
| 期限切れ・回数超過・無効化されたリンクは、受諾できない(理由を区別しない)               | `apps/server/src/routes/invitations.test.ts`「存在しない・形式違い・期限切れ・取り消し・回数超過は、同じ 404。参加しない」<br>`apps/server/src/routes/invitations.test.ts`「有効期限は、受諾の時点の DB の時刻で判定する」 |
| 受諾にはログインが必須                                                                 | `apps/server/src/routes/invitations.test.ts`「ログインしていないと 401」<br>`apps/web/src/pages/InvitePage.test.tsx`「未ログインなら、ログイン画面へ移す」                                  |
| トークンは、平文で保存せず、ハッシュで保存する                                         | `apps/server/src/routes/invitations.test.ts`「トークンは、この応答でだけ返し、DB にはハッシュだけを保存する」                                                                               |
| 使用回数は、原子的に消費し、同時に受諾されても上限を超えない                           | `apps/server/src/routes/invitations.test.ts`「同時に受諾されても、上限を超えない(上限 3 に 12 人)」<br>`apps/server/src/routes/invitations.test.ts`「同じ人が同時に何度受諾しても、回数は 1 回だけ消費する」 |
| 招待リンクで、別の人が参加できる(画面)                                                 | `e2e/invitation.spec.ts`「招待リンクで別の人が(未ログインから登録して)参加し、取り消すと無効になる」<br>`apps/web/src/pages/InvitePage.test.tsx`「ワークスペース名を示し、「参加する」で受諾して」 |

### FR-302 ユーザーのキック(M)

| 基準                                                                                     | 確かめるテスト                                                                                                                                                                                  |
| ---------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| (1) そのワークスペースだけに効く(セッションは失効せず、他のワークスペースは使える)       | `apps/server/src/routes/workspaces.test.ts`「キックは、そのワークスペースだけに効く」<br>`apps/server/src/routes/kick.test.ts`「キック後の遮断: ワークスペースを指定する API は 403、チャンネル・メッセージを指定する API は 404」 |
| (2) 遮断: REST は 403(ワークスペース指定)・404(チャンネル・メッセージ指定)。WebSocket は、即時に除外し、再参加も拒否する | `apps/server/src/routes/kick.test.ts`「キックされた人の全ソケット(別のタブも)に workspace:removed が届き」<br>`apps/server/src/routes/kick.test.ts`「キックの後に、つなぎ直しても、そのワークスペースのルームには入らない」<br>`apps/server/src/realtime/realtime.test.ts`「kicked のワークスペースの ws・ch ルームには参加しない」 |
| (3) ChannelMember と ThreadMember が削除される(DM・プライベート含む)。過去メッセージは残る | `apps/server/src/routes/kick.test.ts`「Membership が kicked になり、そのワークスペースの ChannelMember(DM・プライベートを含む)と ThreadMember が消える」<br>`apps/server/src/routes/kick.test.ts`「キック済みの人の過去の投稿は、他の人には、そのまま見える」 |
| (4) kicked になり、有効なリンクでも再参加できない                                        | `apps/server/src/routes/kick.test.ts`「キックされた人は、有効な招待リンクでも再参加できない」<br>`apps/server/src/routes/invitations.test.ts`「kicked は、再参加できない。無効なリンクと同じ 404」 |
| (5) オーナー自身はキックできない。オーナー以外の操作は不可                               | `apps/server/src/routes/kick.test.ts`「オーナー自身は、キックできない(400)」<br>`apps/server/src/routes/kick.test.ts`「オーナーだけ。メンバーは 403」                                            |
| キックと同時の参加・招待・DM の作成でも、kicked の人に参加の行が残らない                 | `apps/server/src/routes/kick.test.ts`「本物のキックと、同時の参加・招待・DM の作成を、並べても」<br>`apps/server/src/routes/kick.test.ts`「キックの途中の参加(パブリック)は、キックのあとに判定されて、403 になり」 |
| 画面: キックされた人の画面が、リロードなしに閉じる。オーナーの操作は確認つき             | `apps/web/src/pages/WorkspaceHome.test.tsx`「キック: 確認してから実行し」<br>`apps/web/src/chat/realtime-routing.test.ts`「そのワークスペースの画面にいるなら、ホームへ移す」<br>`e2e/kick-delete.spec.ts`「キックが、相手の画面に、リロードなしで反映される」 |

### FR-303 チャンネルの追加・削除(M)

| 基準                                                                                          | 確かめるテスト                                                                                                                                                                                      |
| --------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| オーナーがチャンネルを追加できる                                                              | `apps/server/src/routes/channels.test.ts`「メンバーも作成できる(パブリック・プライベートとも)」<br>`apps/server/src/routes/channels.test.ts`「作成すると 201。作成者は参加者になる」                |
| オーナーが削除できる(オーナー以外は 403。general・DM は不可)                                | `apps/server/src/routes/channel-delete.test.ts`「(2) オーナーでない人」<br>`apps/server/src/routes/channel-delete.test.ts`「(5) オーナーは、パブリックも、自分が参加していないプライベートも、削除できる(204)」 |
| 削除時は確認ダイアログを表示する                                                              | `apps/web/src/pages/ConfirmAction.test.tsx`「キャンセルすると、何も起きない」<br>`apps/web/src/pages/WorkspaceHome.test.tsx`「チャンネルの削除: 確認(対象の名前つき)をしてから実行する」          |
| 配下の全データが、1 つのトランザクションで消え、削除後のアクセスは 404                        | `apps/server/src/routes/channel-delete.test.ts`「配下のデータが、すべて消える」<br>`apps/server/src/routes/channel-delete.test.ts`「削除後は、チャンネル・メッセージ・添付を指定する API は、すべて 404」<br>`apps/server/src/routes/channel-delete.test.ts`「本物の削除と、同時の投稿を並べても、メッセージが残らない」 |
| 添付は、同じトランザクションで削除キューに登録し、実体は非同期に削除する                      | `apps/server/src/routes/attachments.test.ts`「メッセージの行の削除(チャンネル削除の連鎖など)でも、添付の行が消え」<br>`apps/server/src/routes/channel-delete.test.ts`「配下のデータが、すべて消える」 |
| 削除が、相手の画面に、リロードなしで反映される                                                | `apps/server/src/routes/channel-delete.test.ts`「パブリック: ws ルームの全員(参加していない人も)に届き」<br>`e2e/kick-delete.spec.ts`「チャンネルの削除とキックが、相手の画面に、リロードなしで反映される」 |

### FR-304 キックの解除(M)

| 基準                                                                                  | 確かめるテスト                                                                                                                                                  |
| ------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| オーナーだけが、解除できる(kicked の行を削除する)                                     | `apps/server/src/routes/kick.test.ts`「キック済みの一覧は、オーナーだけが見られる」<br>`apps/server/src/routes/kick.test.ts`「active なメンバー・存在しないユーザー・形式違いの解除は 404」 |
| 解除しただけでは、自動で参加しない。新しい招待リンクから再参加できる                   | `apps/server/src/routes/kick.test.ts`「解除すると、新し」<br>`apps/server/src/routes/kick.test.ts`「解除しただけでは、ルームに入らない」<br>`e2e/kick-delete.spec.ts`「解除と再招待で戻れる」 |
| 画面(メンバー管理)から、確認つきで解除できる                                          | `apps/web/src/pages/WorkspaceHome.test.tsx`「キック済みの一覧と、解除(確認つき)」                                                                                |

## 5. 通知(ブラウザ上のみ)

### FR-401 未読通知(M)

| 基準                                                                                         | 確かめるテスト                                                                                                                                                                                      |
| -------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 未読メッセージがあるチャンネル・DM に、未読数のバッジを表示する(99 を超えたら 99+)           | `apps/web/src/pages/Unread.test.tsx`「未読があるチャンネルは、太字(unread)で、未読数のバッジが付く」<br>`apps/web/src/pages/Unread.test.tsx`「99 を超えたら 99+」<br>`apps/web/src/chat/unread-cache.test.ts`「99 までは、そのまま。100 以上は 99+」 |
| 既読位置はチャンネル単位でサーバーに保存し、別端末でも共有する(戻らない)                     | `apps/server/src/routes/unread.test.ts`「既読位置は、戻らない(小さい ID では、何もしない)」<br>`apps/server/src/routes/unread.test.ts`「自分の全ソケット(別のタブも)にだけ、更新後の位置と数つきで届く」 |
| チャンネルの未読数は、トップレベルのメッセージだけを数える(返信・自分の投稿・削除済みを数えない) | `apps/server/src/routes/unread.test.ts`「トップレベルの、他の人の、削除済みでないメッセージだけを数える」<br>`apps/server/src/routes/unread.test.ts`「大量のメッセージ・多くのチャンネルでも、1 回の問い合わせで数える」 |
| (1) 未読のあるスレッドがあれば、サイドバーの「スレッド」にバッジが出る                       | `apps/web/src/pages/Unread.test.tsx`「「スレッド」の項目: 未読のスレッドの返信があれば、バッジと太字」<br>`apps/server/src/routes/thread-unread.test.ts`「参加しているスレッドだけに、未読が出る」       |
| (2) スレッドのパネルを開くと、そのスレッドのバッジが消える                                   | `apps/server/src/routes/thread-unread.test.ts`「スレッドを開く(既読にする)と、そのスレッドの未読が 0 になり」<br>`apps/web/src/pages/Unread.test.tsx`「スレッドのパネルを開くと、見た中で最新の返信の ID で、スレッドを既読にする」 |
| (3) スレッド返信は、チャンネルの未読数を増やさない                                           | `apps/server/src/routes/thread-unread.test.ts`「スレッドの返信は、チャンネルの未読数を増やさない」<br>`apps/web/src/chat/realtime-unread.test.ts`「参加しているスレッド(一覧にある)の、他の人の返信で、未読に足す」 |
| 参加前の履歴は、未読にならない(参加した時点の既読位置)                                       | `apps/server/src/routes/unread.test.ts`「パブリックへの参加・プライベートへの招待・DM・general への参加で、参加前の履歴は未読にならず」 |
| 画面の数が、リロードなしに更新され、開くと消える                                             | `apps/web/src/chat/realtime-unread.test.ts`「他の人の投稿で、そのチャンネルの未読に足す」<br>`apps/web/src/pages/Unread.test.tsx`「チャンネルを開いて、最新まで見えているとき」<br>`e2e/unread.spec.ts`「未読数・メンション・スレッドの未読が、二人の画面で、リロードなしに反映され、開くと消える」 |

### FR-402 メンション通知(M)

| 基準                                                                                      | 確かめるテスト                                                                                                                                                                                 |
| ----------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 自分宛メンションが、強調バッジで通知される(未読数とは別に数える)                          | `apps/server/src/routes/unread.test.ts`「メンション数は、トップレベルとスレッドの返信の両方の、未読のものを数える」<br>`apps/web/src/pages/Unread.test.tsx`「メンション数は、強調して、未読数とは別に出る」<br>`e2e/unread.spec.ts`「未読数・メンション・スレッドの未読が、二人の画面で、リロードなしに反映され、開くと消える」 |
| ブラウザの Notification API による通知を行う(ユーザー許可制。本文は出さない)              | `apps/web/src/chat/NotificationButton.test.tsx`「まだ決めていないときは、ボタンを出す。押すと、許可を求める」<br>`apps/web/src/chat/RealtimeProvider.test.tsx`「許可されていて、そのチャンネルを見ていないときは、通知を出す」<br>`apps/web/src/chat/notification.test.ts`「許可されていない(未決定・拒否・未対応のブラウザ)ときは、見ていなくても、出さない」<br>`e2e/badges.spec.ts`「メンションのブラウザの通知: 許可されていれば」 |
| 見ているチャンネルでは、通知しない                                                        | `apps/web/src/chat/notification.test.ts`「見ているとき(タブが見えていて、最新まで表示されている)は、出さない」                                                                                  |
| スレッド返信内のメンションも通知し、そのスレッドに参加していなくてもよい                  | `apps/server/src/routes/thread-unread.test.ts`「スレッドに参加していなくても、返信内のメンションは、チャンネルのメンション数に入り」<br>`apps/server/src/routes/mentions.test.ts`「返信のメンションも、本人にだけ届く」 |
| チャンネル非参加者には通知しない(FR-109)                                                  | `apps/server/src/routes/mentions.test.ts`「参加者でない人をメンションしても、誰にも届かない」<br>`apps/server/src/routes/workspace-badges.test.ts`「参加していないチャンネルのメンション・未読は、数えない」 |
| 通知の文面・抜粋に、HTML の注入がない                                                     | `apps/web/src/chat/xss-paths.test.tsx`「通知の文面は、文字列(Notification は、HTML を解釈しない)で、メッセージの本文を含まない」                                                              |

### FR-403 通知設定(ミュート)(S)

| 基準                                                                                    | 確かめるテスト                                                                                                                                                                                 |
| --------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| チャンネル単位でミュートを設定・解除できる(DM・general も。自分だけの設定)              | `apps/server/src/routes/mute.test.ts`「設定・解除できる(冪等)」<br>`apps/server/src/routes/mute.test.ts`「既定チャンネル(general)・DM にも、設定できる」<br>`apps/server/src/routes/mute.test.ts`「そのユーザーだけの設定」 |
| ミュートしたチャンネルは、未読バッジを出さない                                          | `apps/web/src/pages/Mute.test.tsx`「ミュート中: 薄く(muted)、ミュートの印が付き、未読数のバッジと太字が出ない」<br>`apps/web/src/chat/realtime-unread.test.ts`「message:created: ミュート中のチャンネルは、未読にも」 |
| そのチャンネル内のスレッド未読も、サイドバーの「スレッド」バッジに含めない              | `apps/web/src/chat/unread-cache.test.ts`「「スレッド」のバッジの合計は、ミュート中のチャンネルのスレッドを含めない」<br>`apps/server/src/routes/mute.test.ts`「各スレッドに、チャンネルの muted が付く」 |
| 自分宛メンションは、バッジと Notification API の両方で通知する                          | `apps/server/src/routes/mute.test.ts`「メンション数は、ミュート中も含まれる」<br>`apps/web/src/pages/Mute.test.tsx`「ミュート中でも、メンション数のバッジは出る」<br>`apps/web/src/chat/realtime-unread.test.ts`「mention:created: ミュート中でも、メンション数に足す」<br>`e2e/mute.spec.ts`「ミュートした人のサイドバーには、投稿の未読が出ず、メンションは出る」 |
| 別のタブ・リロードにも反映される。相手には影響しない                                    | `apps/server/src/routes/mute.test.ts`「自分の全ソケット(別のタブも)にだけ届く」<br>`e2e/mute.spec.ts`「別のタブで、ミュートすると、もう一方のタブにも、リロードなしで反映される」 |

## 6. 非機能要件(要件定義書 §5)

### 性能

| 基準                                                                  | 確かめる方法                                                                                                                                                                         |
| --------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 投稿から他クライアントの表示まで、通常 1 秒以内(目標)               | `e2e/performance.spec.ts`「投稿から相手の画面に表示されるまで、通常 1 秒以内」(12 件を測り、中央値 1 秒未満・遅い 1 件を除いて 2 秒未満。ローカルの Chromium で、中央値は約 40ms) |
| 履歴はページング(50 件ずつ)で取得する                                | `apps/server/src/routes/messages.test.ts`「50 件ずつ。cursor で次のページ」<br>`apps/server/src/routes/threads.test.ts`「50 件ずつ。cursor で続きを取る」<br>`apps/server/src/routes/search.test.ts`「50 件ずつ、cursor でページングできる」 |

### セキュリティ(認証・Web)

| 基準                                                        | 確かめるテスト                                                                                                                                                                              |
| ----------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| パスワードは、bcrypt または argon2 でハッシュ化する         | `apps/server/src/auth/password.test.ts`「argon2id のハッシュを作り、元の文字列は含まれない」<br>`apps/server/src/auth/password.test.ts`「同じ文字列でも、毎回、異なるハッシュになる(ソルト)」 |
| HTTPS 前提(本番は、Secure の Cookie・HSTS・https のオリジン) | `apps/server/src/app.test.ts`「本番では、Secure も付く」<br>`apps/server/src/security-headers.test.ts`「Strict-Transport-Security: 本番だけ」<br>`apps/server/src/config.test.ts`「ALLOWED_ORIGIN は、https のオリジン」 |
| XSS 対策(マークダウンの無害化。検索・通知・メンションの経路も) | `apps/web/src/chat/Markdown.test.tsx`「生の HTML は描画しない」<br>`apps/web/src/chat/xss-paths.test.tsx`「検索結果の抜粋」<br>`apps/server/src/security-headers.test.ts`「Content-Security-Policy: 同じオリジンだけ」<br>`e2e/messages.spec.ts`「マークダウンの整形・XSS の無害化」 |
| CSRF 対策(状態を変える全ルートで、Origin を検証する。Cookie は SameSite=Lax) | `apps/server/src/app.test.ts`「存在しないパスへの POST も、Origin がなければ 403」<br>`apps/server/src/routes/security.test.ts`「(2) Origin: 状態を変える全ルートは、Origin がない・許可されていないとき 403 で、何も変更されない」<br>`apps/server/src/security-headers.test.ts`「本番: 登録・ログインで、HttpOnly・Secure・SameSite=Lax・Path=/ が付く」 |
| SQL インジェクション対策(攻撃の文字列が、文字として扱われる) | `apps/server/src/routes/sql-injection.test.ts`「メッセージの本文: そのまま保存され」<br>`apps/server/src/routes/sql-injection.test.ts`「絞り込み(参加者の q・DM の相手・メンション)」<br>`apps/server/src/routes/security.test.ts`「(4) 入力: 不正な入力は、4xx になり、500 にならず、何も変更されない」 |
| ログイン試行のレート制限                                    | `apps/server/src/routes/login.test.ts`「同じ接続元とユーザー名の組で、5 回失敗すると、6 回目は 429」<br>`apps/server/src/routes/login.test.ts`「同じ接続元からは、ユーザー名を変えても、15 分に 30 回まで」<br>`apps/server/src/rate-limit.test.ts`「上限までは通し、超えたら拒否する」 |
| 依存の脆弱性(重大度が高以上)を、CI で監査する               | `.github/workflows/ci.yml`「pnpm audit」                                                                                                                                                     |

### セキュリティ(認可)

| 基準                                                                      | 確かめるテスト                                                                                                                                                                             |
| ------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 全 API で、リクエストごとに、所属を確認する(IDOR 対策)。表にない新しいルートは、失敗する | `apps/server/src/routes/security.test.ts`「サーバーが登録した全ルートが、表にある」<br>`apps/server/src/routes/security.test.ts`「(1) 認証: 公開ルート以外は、未ログインで 401」<br>`apps/server/src/routes/security.test.ts`「(3) 認可(IDOR)」 |
| キャッシュした所属情報に頼らない(キックの直後から、遮断される)            | `apps/server/src/routes/workspaces.test.ts`「所属の状態は、リクエストのたびに DB で確認する」<br>`apps/server/src/routes/messages.test.ts`「キックで ChannelMember の行が消えた人は、読めない(404)」 |
| エラーの応答に、内部の情報(スタックトレース・SQL・パス)が出ない          | `apps/server/src/security-headers.test.ts`「スタックトレース・SQL・内部のパス・パラメータが、応答(本文・ヘッダ)に出ず」<br>`apps/server/src/app.test.ts`「想定外のエラーは 500。詳細は、応答に出さない」 |

### セキュリティ(WebSocket)

| 基準                                                               | 確かめるテスト                                                                                                                                                                        |
| ------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| ハンドシェイク時に Origin を検証する(Cross-Site WebSocket Hijacking 対策) | `apps/server/src/realtime/realtime.test.ts`「Origin がない・許可されていない Origin の接続は拒否される」<br>`apps/server/src/realtime/realtime.test.ts`「セッションがない・不正・期限切れの接続は、拒否される」 |
| 接続ごと・イベントごとにチャンネル参加を確認する                   | `apps/server/src/realtime/realtime.test.ts`「接続時に、DB の所属から、ルームに参加する」<br>`apps/server/src/realtime/realtime.test.ts`「クライアントからのイベントは無視される」<br>`apps/server/src/realtime/realtime.test.ts`「プライベートチャンネルのメッセージは、参加者だけに届く」 |
| キック・チャンネル退出時は、購読中のルームから即時に除外する       | `apps/server/src/routes/kick.test.ts`「キックされた人の全ソケット(別のタブも)に workspace:removed が届き」<br>`apps/server/src/realtime/realtime.test.ts`「退出: 本人(全タブ)に channel:left」 |

### ファイル

| 基準                                                           | 確かめるテスト                                                                                                                                                                                  |
| -------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 拡張子だけでなく、MIME とマジックナンバーも検証する           | `apps/server/src/routes/attachments.test.ts`「形式は、拡張子や Content-Type ではなく、内容で判定する」<br>`apps/server/src/storage/image-type.test.ts`「先頭がずれている(前に空白がある)ものは、認めない」 |
| サイズ上限を設ける                                             | `apps/server/src/routes/attachments.test.ts`「画像: ちょうど 10MB は通り、10MB + 1 バイトは 413」<br>`apps/server/src/routes/profile.test.ts`「ちょうど 2MB は許可し、1 バイトでも超えたら 413」 |
| 取得は認可付き URL。削除済みメッセージの添付は取得できない    | `apps/server/src/routes/attachment-files.test.ts`「参加者でない人(同じワークスペース・別のワークスペース)は 404」<br>`apps/server/src/routes/attachment-files.test.ts`「メッセージを削除すると、添付は、すぐに 404 になる」 |
| 保存先の外のファイルを、読み書きできない                       | `apps/server/src/storage/storage.test.ts`「保存先の外のファイルは、読み書き・削除できない」                                                                                                      |

### 可用性

| 基準                                                         | 確かめるテスト                                                                                                                                                                  |
| ------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| DB の定期バックアップを行える(スクリプトと手順。実行の予定は運用で決める) | `apps/server/src/ops/backup.test.ts`「バックアップを取り、別の DB に復元すると、データが戻る」<br>`apps/server/src/ops/backup.test.ts`「keep 個だけ残し、古い世代を消す」<br>`apps/server/src/ops/backup.test.ts`「失敗したときは、壊れたファイルを残さず、前のバックアップも消さない」<br>`README.md`「バックアップ」 |
| 復元できる(往復で、データが戻る)                             | `apps/server/src/ops/backup.test.ts`「すでにデータがある DB には、--clean で、上書きして戻せる」<br>`apps/server/src/ops/backup.test.ts`「壊れたバックアップからは、復元に失敗する」 |
| 終了の処理(SIGTERM)で、処理中を終えて、閉じる                | `apps/server/src/shutdown.test.ts`「SIGTERM: 新しい接続を止め」                                                                                                                  |
| 本番向けの配信と環境変数の検証                               | `apps/server/src/static.test.ts`「存在しないハッシュつきのファイル(/assets)は、画面の HTML ではなく、404」<br>`apps/server/src/config.test.ts`「欠けているものは、まとめて知らせる」 |

### 互換性(最新の Chrome / Edge / Firefox / Safari のデスクトップ版)

| 基準                                                                                      | 確かめる方法                                                                                                                                                                                                            |
| ----------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Chrome・Edge(Chromium)・Firefox・Safari(WebKit)で、主要なフローが通る(登録・ワークスペース・招待・投稿・相手の画面への反映・スレッド・リアクション) | `playwright.config.ts`「name: 'webkit'」<br>`playwright.config.ts`「name: 'firefox'」<br>`playwright.config.ts`「name: 'chromium'」<br>`e2e/chat.spec.ts`「リロードなしに、投稿・チャンネルの作成・招待・参加が、相手の画面に反映される」<br>`e2e/threads.spec.ts`「スレッドの返信とリアクションが、リロードなしに反映される」 |
| CI で、3 つのエンジンを実行する                                                           | `.github/workflows/ci.yml`「playwright install --with-deps chromium firefox webkit」                                                                                                                                  |

### 保守性

| 基準                                                             | 確かめる方法                                                                                                                                                                                     |
| ---------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 認可・マークダウン変換など、重要ロジックに、自動テストがある     | `scripts/coverage-key-files.mjs`「認可のガード」<br>`scripts/coverage-key-files.mjs`「マークダウンの変換と無害化」<br>`scripts/coverage-key-files.mjs`「既読と未読の集計」(行 90% 以上の目標を、CI に表で表示する) |
| CI で、lint とテストを実行する                                   | `.github/workflows/ci.yml`「pnpm lint」<br>`.github/workflows/ci.yml`「pnpm test:coverage」<br>`.github/workflows/ci.yml`「pnpm test:e2e」                                                         |

### プライバシー

| 基準                                                                       | 確かめるテスト                                                                                                                                                                              |
| -------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| パスワード・トークン・Cookie・Authorization を、ログに出力しない           | `apps/server/src/security-headers.test.ts`「パスワード・リカバリーコード・セッションのトークン・招待のトークン・Cookie・Authorization が、全ルー」<br>`apps/server/src/app.test.ts`「Cookie と Authorization ヘッダの値は、ログに出ない」 |
| リカバリーコードが、ログ・ブラウザの保存領域に残らない                     | `apps/server/src/routes/recover.test.ts`「パスワード・リカバリーコード・Cookie が、ログに出ない」<br>`apps/web/src/pages/RecoverPage.test.tsx`「コードは、ブラウザの保存領域(localStorage・sessionStorage)に、書かれない」 |
| セッションのトークンは、応答の本文に出ない                                 | `apps/server/src/security-headers.test.ts`「セッションのトークンは、応答の本文に出ない(Cookie でだけ渡す)」                                                                               |
