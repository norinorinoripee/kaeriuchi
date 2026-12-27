# U8 コードの作成：まとめ

3つに分けて作った（1. ログイン 2. 同期 3. AWS の構成）。PR #19。2026-12-27 に、AWS の構成と保存先をサーバーレス（Lambda・CloudFront・DynamoDB）に作り直した（PR #39）。

## 1. ログイン

| 場所 | 内容 |
|---|---|
| `server/auth/tokens.ts` | 乱数（32バイト）・8けたの番号・ハッシュ・期限・回数の上限・端末の名前 |
| `server/auth/service.ts` | メールのリンク（15分・1回きり）、セッション（30日・使うたびに延びる）、端末をつなぐ番号（10分・接続元ごとに10分に5回まちがえで止める）、端末の一覧・ほかの端末のログアウト、パスキー、ログインのし直し（10分）、アカウントの削除と7日のうちの取り消し |
| `server/auth/{memory,dynamo}.ts` | 保存先（ハッシュだけを保存） |
| `server/auth/mail.ts` | 開発用（リンクを画面に出す）と SES |
| `server/auth/http.ts`・`app/api/auth/[action]/route.ts` | Cookie（HttpOnly・SameSite=Lax・HTTPS では Secure と `__Host-`）、出どころの確認（CSRF）、接続元ごとの上限 |
| `app/login/*`・`app/parent/devices` | ログイン・リンクを開いたところ（削除の手続き中なら取り消しを選ぶ）・番号でつなぐ・端末の一覧とパスキー |
| `client/store/repo.ts` の `adoptAccount` | ログインしたアカウントと端末の記録を結ぶ。別のアカウントの記録とは混ぜない |

## 2. 同期

| 場所 | 内容 |
|---|---|
| `server/sync/merge.ts` | まとめ方：プロフィール・ミスモン・テスト・バトルは版、保護者の設定は時刻、報告は足すだけ、削除が勝つ |
| `server/sync/validate.ts` | 送られた変更の形（Zod）。1件 64KB・1回 200件、ほかの保護者の記録・未来の日付は受けない。PIN とメールアドレスは落とす |
| `server/sync/service.ts` | 同期（1つのトランザクションで送る・受け取る）、子どもの削除と取り消し（7日）、アカウントの削除の印、書き出し、AI の回数（子どもごと） |
| `server/sync/{memory,dynamo}.ts` | 保存先。DynamoDB は家庭ごとの権限で触る。同じ家庭の書き込みは順番に、100件を超えたら分けて入れる |
| `server/dynamo/`・`server/purge.ts`・`lambda/` | 接続と表の鍵・毎日の削除・Lambda の入口（`web.cjs`・`purge.ts`） |
| `app/api/sync`・`app/api/account/[action]` | 同期・書き出し・子どもの削除と取り消し・アカウントの削除（削除と書き出しはログインのし直しが要る） |
| `client/sync/engine.ts`・`runner.ts` | 端末の同期。起動・前に戻ったとき・変更の5秒後・オンラインに戻ったとき。失敗は最大5分まで間隔をあける。初めては端末の記録を全部送る。ログアウトさせられたらログインの画面へ |
| `server/ai/guard.ts`・`client/ai/api.ts` | AI の1日の回数を子どもごとに。ログインしていれば、その子がこの保護者の子どもかを確かめ、データベースで数える。本番はログインが要る |
| `components/auth/reauth.tsx`・`app/parent/data`・`components/sync-status.tsx` | ログインのし直し（パスキーかメール）、消したデータ、アカウントの削除、クラウドの書き出し、保護者メニューの同期の状態 |
| `client/store/db.ts`（v4） | 報告の表（送ったあとも一覧に残す） |

## 3. AWS の構成

| 場所 | 内容 |
|---|---|
| `infra/cdk/` | Zone・Cert・Code・Mail・Data・App・Ops の7つのスタック（費用の知らせ 20 USD） |
| `infra/cdk/test/stacks.test.ts` | 構成のテスト（権限・家庭の分け方・CloudFront だけが入れること・使わなくてもお金がかかる部品がないこと）とスナップショット |
| `.github/workflows/deploy.yml`・`scripts/deploy-beta.mjs`・`infra/aws/github-deploy-role.yaml`・`docs/deploy.md` | GitHub からのデプロイ（OIDC。マージで自動・main だけ・個人の情報は記録で伏せる） |
| `scripts/build-lambda.mjs`・`scripts/check-lambda.mjs` | Lambda に渡す形にする・その形のまま起動して確かめる（CI でも動かす） |

## 確かめたこと（2026-12-27）
- 単体テスト 504件（メモリと DynamoDB Local で同じテスト。同時の書き込み・100件を超える書き込み・途中で止まったあとのやり直しも）、構成のテスト 26件
- E2E（Chromium は手元、WebKit は CI。axe・CSP）。DynamoDB Local につないだ状態でも
- Lambda に渡す zip をひろげて、同じ形で起動（ログイン・同期・大きすぎる本文を断る・毎日の削除）
- デプロイと削除の手順を、偽の AWS で通し（初回・やり直し・削除・途中で失敗した削除のやり直し・権限のエラー）
- 画面の大きさ：いちばん大きい `/battle` も予算 200KB 以内

## まだできていないこと
- 本物の AWS へのデプロイ。家庭の分け方（IAM）は、偽物の DynamoDB では確かめられないので、`docs/deploy.md` の 3 の一覧で確かめる
- パスキーの登録とログインの実機での確認（127.0.0.1 では WebAuthn が使えない。Issue #8 に足す）
- SES の試しの状態を外す申請、本物のメールが届くかの確認
- 同意の文に「削除してから最長14日で完全に消える」「運営者は個人」を入れて、法律面を確かめる
