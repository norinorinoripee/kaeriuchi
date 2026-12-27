# U8 インフラ設計：AWS の構成

2026-12-27 に決定（ユーザー）：**サーバーレス**（AWS Lambda・Amazon CloudFront・Amazon DynamoDB）。構成は **AWS CDK（TypeScript）**、メールは **Amazon SES**。データは東京リージョン（ap-northeast-1）だけに置く。

> 2026-11-14 の決定は、ECS Fargate・ALB・RDS for PostgreSQL だった（最小の大きさでも、使わなくても月 約10,600円）。一度もデプロイしないうちに、費用を下げるために作り直した。前の構成は git の履歴（`d619990` まで）にある。

## 1. 構成

```mermaid
flowchart LR
  U[利用者] -->|HTTPS| CF[CloudFront<br/>証明書・接続元の番号]
  CF -->|署名つき OAC| L[Lambda Web Functions<br/>アプリ・最大3つ]
  L --> A[(DynamoDB<br/>Auth)]
  L -->|FamilyRole<br/>その家庭だけ| R[(DynamoDB<br/>Records)]
  L --> B[Bedrock<br/>東京・大阪]
  L --> M[SES]
  S[EventBridge Scheduler<br/>毎日 3:17] --> P[Lambda<br/>毎日の削除]
  P --> A
  P --> R
```

| 部品 | 中身 |
|---|---|
| アプリ | Lambda Web Functions（arm64・2GB・待ち時間 60秒）。Next.js の standalone をそのまま動かす。使われているときだけ動き、同時に動く箱は最大3つ（費用の歯止め） |
| 入口 | CloudFront。画面と API は毎回アプリに聞き（家庭の記録を残さない）、名前に中身の印が入った部品（`/_next/static/`）だけ覚えさせる。Lambda は CloudFront が署名した通信だけを受ける |
| 保存先 | DynamoDB の2つの表（使った分だけの料金）。保存時の暗号化は AWS の鍵（無料）。7日のうちのどの時点にも戻せるバックアップ・削除保護 |
| 家庭の分け方 | アプリは、ログインした保護者の ID を印に付けて `FamilyRole` になってから `Records` を読み書きする。印とちがう家庭の行は AWS が断る（U8-SEC-4）。本物の AWS では `scripts/check-family-isolation.mjs` で確かめる（同じ決まりの一時的なロールと、うその家庭2つを使う。Issue 41 の手順9） |
| ログ | CloudWatch Logs（30日） |
| 攻撃への備え | CloudFront に無料で付く Shield Standard、接続元ごとの回数の制限、同時に動く箱の上限。WAF はなし（β版） |

### 費用

| もの | 月の目安（β版。知り合いの数家庭） |
|---|---|
| サブドメインの置き場所（Route 53） | 約80円 |
| Lambda・CloudFront・DynamoDB・S3・ログ・バックアップ | 約20〜200円（使った分） |
| **合計（AI の分は別）** | **約100〜300円** |

- 単価は 2026-12-27 に AWS の公開の料金表（東京）で確かめた。1ドル154円で計算
- 費用の知らせ（AWS Budgets）は **月 20 USD（約3,000円）**。AI の分も入る

### 比べたもの

| 案 | 使わないときの月の費用 | 選ばなかった理由 |
|---|---|---|
| Fargate・ALB・RDS（前の決定。すでに最小の大きさ） | 約10,600円 | 使わなくてもかかる |
| Lambda ＋ Aurora DSQL | 約100〜300円 | 費用は DynamoDB と変わらない。行ごとのアクセス制御（RLS）がなく、家庭を AWS の側で分けにくい |
| **Lambda ＋ DynamoDB** | **約100〜300円** | 採用。家庭ごとの分け方を AWS の権限でもかけられ、事例も多い |

### 公開の前に決め直すこと

前の設計にあった「本番の構成」（WAF・VPC エンドポイント・2台）は、サーバー前提だったのでなくした。だれでも使える形で公開する前に、WAF・箱の上限・費用の知らせ・バックアップの日数を決め直す。

## 2. CDK のスタック（`infra/cdk/`）

| スタック | 中身 |
|---|---|
| `Zone` | サブドメインのホストゾーン（Route 53）。最初にこれだけをデプロイし、NS を DNS に足す |
| `Cert` | サイトの証明書（ACM）。CloudFront の決まりで、これだけバージニア（us-east-1）に置く。個人の情報は入らない |
| `Code` | アプリの zip の置き場所（S3。アプリより先に送れるように分ける） |
| `Mail` | SES の送信元の確認（DKIM）・MAIL FROM・DMARC・送信の設定（届かないアドレスには送らない） |
| `Data` | DynamoDB の2つの表（`Auth`・`Records`） |
| `App` | Lambda（アプリ・毎日の削除）、CloudFront、名前（A レコード）、権限、EventBridge Scheduler |
| `Ops` | Budgets（月 20 USD）、アラーム（アプリの 5xx・箱の上限・毎日の削除の失敗。メール） |

### コードで決めたこと（2026-12-27）

- **接続元の番号は CloudFront が見た値だけを使う**：CloudFront Functions で `x-kaeriuchi-client-ip` を書き直す。送られてきた `X-Forwarded-For` は信じない。IPv6 は、1人が番号を変え放題で回数の制限が効かなくなるので使わない
- **断るときも本文を読み切る**：Lambda は、送られた本文を読み切る前に返事をすると通信が切れるため
- **新しい版への切り替え**：新しい版が起動できてから切り替わる。起動できなければ、前の版のまま
- **ログ・表の鍵は AWS が管理するもの**：自分の KMS の鍵は1つ月 約150円かかり、β版では得るものが少ない
- **消すとき**：表のバックアップを止めてから消す（付けたまま消すと、AWS が控えを35日残す）
- **アカウントの取り違えを防ぐ**：`KAERIUCHI_AWS_ACCOUNT` と、ログインしたアカウントが違えば止める

- 環境は `beta`（まず1つ）。
- CI では `cdk synth` とスナップショットのテストだけを動かす（AWS には触らない。CI に AWS の認証情報を置かない。デプロイは別のワークフロー）。保存先は、CI では偽物の DynamoDB（`amazon/dynamodb-local`）で確かめる。**偽物には権限の仕組みがないので、家庭の分け方は初めのデプロイのときに本物で確かめる**（`docs/deploy.md` の 3）。
- **デプロイは GitHub Actions から OIDC で行う**（2026-12-26 に決定。それまでは「手元の PC からだけ」）：`main` へのマージで自動で始まる（マージが承認。`main` にはテストに通った PR だけが入る）。AWS のロールは、このリポジトリの `main`・環境「beta」だけを信じる（`infra/aws/github-deploy-role.yaml`。担当が1回だけ作り、CDK の構成とは分ける）。手順は `docs/deploy.md`。Claude の作業環境は、これまでどおり AWS に触らない

## 3. AWS アカウントとドメイン（2026-11-15 に決定）

- **AWS アカウント**：個人のアカウントを使う（すでにあるもの。新しいアカウント向けの無料のクレジットは使えない）
- **ドメイン**：個人で取得しているドメインを使う。**かえりうち用のサブドメイン（例：`kaeriuchi.<個人のドメイン>`）だけを Route 53 に任せる**。いまの DNS に、Route 53 の NS レコード（4行）を足す。ドメイン本体（メールなど）は変えない
- CDK で、サブドメインのホストゾーン、ACM の証明書（DNS で確認）、SES の送信元の確認（DKIM）、CloudFront への名前を作る。費用は月 約80円
- 個人のアカウントで子どものデータを預かるので、プライバシーポリシーと同意の文の「運営者」は個人になる。「会社としての権利の確認」「同意の文の法律面の確認」のときに、あわせて確かめる

## 4. あなたに用意してもらうもの（AWS の準備のとき）

1. Bedrock の準備（`docs/aws-account-setup.md`、U2 のまま。個人のアカウントで）
2. サブドメインの名前を決め、`cdk deploy` のあと、表示される NS レコード4行をいまの DNS に足す
3. SES の「試しの状態」を外す申請（数日かかることがある）
4. CDK の準備（`cdk bootstrap`。東京とバージニア）と、GitHub が使うロール・環境「beta」（手順は `docs/deploy.md` の 1）
