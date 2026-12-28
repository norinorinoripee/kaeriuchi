import { readFileSync } from "node:fs";
import { parseEnv } from "node:util";
import { App } from "aws-cdk-lib";
import { Match, Template } from "aws-cdk-lib/assertions";
import { describe, expect, it } from "vitest";
import { CLIENT_IP_HEADER } from "../lib/app";
import {
  BETA_DEFAULTS,
  betaConfigFromEnv,
  type EnvConfig,
} from "../lib/config";
import { buildKaeriuchi } from "../lib/kaeriuchi";

/**
 * AWS には触らずに、構成（CloudFormation のテンプレート）を作って確かめる（infrastructure-design.md §2）。
 * スナップショットは、構成の変わり目をレビューで見るためのもの（pnpm test:update で更新）
 */

const env = {
  KAERIUCHI_AWS_ACCOUNT: "123456789012",
  KAERIUCHI_DOMAIN: "kaeriuchi.example.jp",
  KAERIUCHI_ALERT_EMAIL: "alerts@example.jp",
  KAERIUCHI_OPERATOR_NAME: "運営者テスト",
  BEDROCK_MODEL_ANALYZE: "anthropic.claude-sonnet-test-v1:0",
  BEDROCK_MODEL_GENERATE: "anthropic.claude-sonnet-test-v1:0",
  BEDROCK_MODEL_VERIFY: "anthropic.claude-haiku-test-v1:0",
  BEDROCK_MODEL_GRADE: "anthropic.claude-haiku-test-v1:0",
  KAERIUCHI_VERSION: "abc1234",
  KAERIUCHI_CODE_KEY: "abc1234.zip",
  KAERIUCHI_CODE_VERSION_ID: "version-1",
};

function build(overrides: Partial<EnvConfig> = {}) {
  const app = new App({
    context: { "@aws-cdk/core:defaultCrossStackReferences": "strong" },
  });
  const stacks = buildKaeriuchi(app, {
    ...betaConfigFromEnv(env),
    ...overrides,
  });
  const t = Object.fromEntries(
    Object.entries(stacks).map(([k, s]) => [k, Template.fromStack(s)]),
  ) as Record<keyof typeof stacks, Template>;
  return { app, t };
}

describe("設定", () => {
  it("足りない値があれば止める。違うアカウント・国外で処理されるモデルは使わない", () => {
    expect(() => betaConfigFromEnv({})).toThrow(/BEDROCK_MODEL_ANALYZE/);
    expect(() =>
      betaConfigFromEnv({ ...env, CDK_DEFAULT_ACCOUNT: "999999999999" }),
    ).toThrow(/AWS_PROFILE/);
    expect(() =>
      betaConfigFromEnv({ ...env, KAERIUCHI_AWS_ACCOUNT: "12" }),
    ).toThrow(/12けた/);
    expect(() =>
      betaConfigFromEnv({ ...env, BEDROCK_MODEL_GRADE: "apac.anthropic.x" }),
    ).toThrow(/国外/);
    expect(() =>
      betaConfigFromEnv({ ...env, BEDROCK_MODEL_GRADE: "in.anthropic.x" }),
    ).toThrow(/国外/);
    // 考える量は、対応していないモデルでも止めない（モデル ID だけで替えられるように）
    expect(
      betaConfigFromEnv({
        ...env,
        BEDROCK_MODEL_GRADE: "qwen.qwen3-vl-235b-a22b",
        BEDROCK_REASONING_GRADE: "low",
      }).bedrockReasoning.grade,
    ).toBe("low");
    expect(() =>
      betaConfigFromEnv({ ...env, BEDROCK_REASONING_GRADE: "high" }),
    ).toThrow(/off・low・medium/);
    expect(() =>
      betaConfigFromEnv({ ...env, KAERIUCHI_DOMAIN: "not a domain" }),
    ).toThrow(/形/);
    expect(betaConfigFromEnv(env)).toMatchObject(BETA_DEFAULTS);
  });
});

describe("β版の構成", () => {
  const { app, t } = build();

  it("すべてのスタックを、循環なく作れる", () => {
    const asm = app.synth();
    expect(asm.stacks.map((s) => s.stackName).sort()).toEqual(
      [
        "KaeriuchiBeta-App",
        "KaeriuchiBeta-Cert",
        "KaeriuchiBeta-Code",
        "KaeriuchiBeta-Data",
        "KaeriuchiBeta-Mail",
        "KaeriuchiBeta-Ops",
        "KaeriuchiBeta-Zone",
      ].sort(),
    );
  });

  it("動いているだけでお金がかかるもの（サーバー・データベース・ロードバランサー・公開 IP・鍵）を置かない", () => {
    const types = Object.values(t).flatMap((x) =>
      Object.values(
        (x.toJSON() as { Resources: Record<string, { Type: string }> })
          .Resources,
      ).map((r) => r.Type),
    );
    expect(
      types.filter((type) =>
        /^AWS::(EC2|ECS|RDS|ElasticLoadBalancingV2|KMS|SecretsManager|WAFv2|ElastiCache)::/.test(
          type,
        ),
      ),
    ).toEqual([]);
    for (const table of Object.values(
      t.data.findResources("AWS::DynamoDB::Table"),
    ))
      expect(table.Properties.BillingMode).toBe("PAY_PER_REQUEST");
  });

  it("置く場所は東京だけ。バージニアに置くのは、CloudFront の証明書だけ", () => {
    const { stacks } = app.synth();
    expect(
      stacks
        .filter((s) => s.environment.region !== "ap-northeast-1")
        .map((s) => [s.stackName, s.environment.region]),
    ).toEqual([["KaeriuchiBeta-Cert", "us-east-1"]]);
    t.cert.resourceCountIs("AWS::CertificateManager::Certificate", 1);
  });

  it("表の形は、アプリのテストで使うもの（server/dynamo/tables.json）と同じ。7日のバックアップ・自動の削除・消せない設定", () => {
    const shapes = JSON.parse(
      readFileSync("../../server/dynamo/tables.json", "utf8"),
    );
    t.data.resourceCountIs("AWS::DynamoDB::Table", 2);
    for (const shape of Object.values(shapes) as object[])
      t.data.hasResource("AWS::DynamoDB::Table", {
        DeletionPolicy: "RetainExceptOnCreate",
        Properties: Match.objectLike({
          ...shape,
          TimeToLiveSpecification: { AttributeName: "expires", Enabled: true },
          PointInTimeRecoverySpecification: {
            PointInTimeRecoveryEnabled: true,
            RecoveryPeriodInDays: 7,
          },
          DeletionProtectionEnabled: true,
        }),
      });
  });

  it("アプリ：Lambda で動かし、決まった版の zip を使い、数の上限を付ける", () => {
    t.app.hasResourceProperties("AWS::Lambda::WebFunctionRevision", {
      BuildConfig: {
        CodeConfig: {
          S3Object: { Key: "abc1234.zip", VersionId: "version-1" },
        },
        RuntimeConfig: { Runtime: "nodejs26.x" },
      },
      ServiceConfig: Match.objectLike({
        TimeoutSeconds: 60,
        EnvironmentVariables: Match.objectLike({
          APP_ENV: "production",
          SYNC_STORE: "dynamo",
          GIT_SHA: "abc1234",
        }),
      }),
    });
    t.app.hasResourceProperties("AWS::Lambda::WebFunctionEndpoint", {
      AuthType: "IamAuth",
      EndpointType: "HomeRegion",
      ScalingConfig: { MaxEnvironments: 3 },
      RevisionWeights: [Match.objectLike({ Weight: 100 })],
    });
    // Lambda が決めるので、入れると断られる名前
    const [revision] = Object.values(
      t.app.findResources("AWS::Lambda::WebFunctionRevision"),
    );
    expect(
      Object.keys(
        revision.Properties.ServiceConfig.EnvironmentVariables,
      ).filter((k) => k.startsWith("AWS_")),
    ).toEqual([]);
  });

  it("アプリには、この CloudFront からだけ入れる。接続元の番号は CloudFront が書きなおす", () => {
    t.app.hasResourceProperties("AWS::Lambda::ResourcePolicy", {
      PolicyDocument: {
        Statement: [
          Match.objectLike({
            Principal: { Service: "cloudfront.amazonaws.com" },
            Action: "lambda:InvokeWebFunctionEndpoint",
            Condition: { StringEquals: { "aws:SourceArn": Match.anyValue() } },
          }),
        ],
      },
    });
    t.app.hasResourceProperties("AWS::CloudFront::OriginAccessControl", {
      OriginAccessControlConfig: Match.objectLike({
        OriginAccessControlOriginType: "lambda",
        SigningBehavior: "always-amz-auth",
        SigningProtocol: "sigv4",
      }),
    });
    const http = readFileSync("../../server/auth/http.ts", "utf8");
    expect(http).toContain(`CLIENT_IP_HEADER = "${CLIENT_IP_HEADER}"`);
    const [fn] = Object.values(
      t.app.findResources("AWS::CloudFront::Function"),
    );
    const handler = new Function(
      `${fn.Properties.FunctionCode}; return handler;`,
    )();
    const request = handler({
      viewer: { ip: "203.0.113.7" },
      request: { headers: { [CLIENT_IP_HEADER]: { value: "1.2.3.4" } } },
    });
    expect(request.headers[CLIENT_IP_HEADER].value).toBe("203.0.113.7");
  });

  it("HTTPS だけ。家庭の記録は CloudFront に残さない（覚えるのは部品だけ）", () => {
    t.app.hasResourceProperties("AWS::CloudFront::Distribution", {
      DistributionConfig: Match.objectLike({
        Aliases: ["kaeriuchi.example.jp"],
        IPV6Enabled: false,
        ViewerCertificate: Match.objectLike({
          MinimumProtocolVersion: "TLSv1.2_2021",
        }),
        DefaultCacheBehavior: Match.objectLike({
          ViewerProtocolPolicy: "redirect-to-https",
          // Managed-CachingDisabled
          CachePolicyId: "4135ea2d-6df8-44a3-9df3-4b5a84be39ad",
          // Managed-AllViewerExceptHostHeader
          OriginRequestPolicyId: "b689b0a8-53d0-40ab-baf2-68738e2966ac",
          FunctionAssociations: [
            Match.objectLike({ EventType: "viewer-request" }),
          ],
        }),
        CacheBehaviors: [Match.objectLike({ PathPattern: "/_next/static/*" })],
      }),
    });
  });

  it("学習の記録には、印（保護者の ID）と同じ家庭の行にしか触れない（U8-SEC-4）", () => {
    t.app.hasResourceProperties("AWS::IAM::Policy", {
      PolicyDocument: {
        Statement: [
          Match.objectLike({
            Sid: "OnlyThisFamily",
            Condition: {
              "ForAllValues:StringEquals": {
                // biome-ignore lint/suspicious/noTemplateCurlyInString: IAM の書き方
                "dynamodb:LeadingKeys": ["${aws:PrincipalTag/guardian}"],
              },
              Null: { "dynamodb:LeadingKeys": "false" },
            },
          }),
        ],
      },
    });
    // 記録の表に触れる権限は、家庭ごとのロールと、毎日の削除だけ。表の全体を見られるのは毎日の削除だけ
    const policies = Object.entries(
      t.app.findResources("AWS::IAM::Policy"),
    ).map(([id, p]) => ({
      id,
      statements: p.Properties.PolicyDocument.Statement as object[],
    }));
    const about = (word: string) =>
      policies
        .filter((p) => JSON.stringify(p.statements).includes(word))
        .map((p) => p.id.replace(/(ServiceRole)?DefaultPolicy.*/, ""));
    expect(about("Records").sort()).toEqual(["FamilyRole", "Purge"]);
    expect(about("dynamodb:Scan")).toEqual(["Purge"]);
  });

  it("jp. のモデルは、プロファイルと、それを通した東京・大阪のモデルだけを許可する", () => {
    const nova = "jp.amazon.nova-2-lite-v1:0";
    const profile = `arn:aws:bedrock:ap-northeast-1:123456789012:inference-profile/${nova}`;
    const { t: jp } = build({
      bedrockModels: {
        analyze: nova,
        generate: nova,
        verify: "qwen.qwen3-vl-235b-a22b",
        grade: nova,
      },
    });
    jp.app.hasResourceProperties("AWS::IAM::Policy", {
      PolicyDocument: {
        Statement: Match.arrayWith([
          Match.objectLike({
            Sid: "InvokeKaeriuchiModelsInTokyoOnly",
            Resource:
              "arn:aws:bedrock:ap-northeast-1::foundation-model/qwen.qwen3-vl-235b-a22b",
          }),
          Match.objectLike({
            Sid: "InvokeKaeriuchiJapanProfiles",
            Resource: profile,
          }),
          Match.objectLike({
            Sid: "InvokeKaeriuchiModelsThroughJapanProfiles",
            Resource: [
              "arn:aws:bedrock:ap-northeast-1::foundation-model/amazon.nova-2-lite-v1:0",
              "arn:aws:bedrock:ap-northeast-3::foundation-model/amazon.nova-2-lite-v1:0",
            ],
            Condition: {
              StringEquals: { "bedrock:InferenceProfileArn": [profile] },
            },
          }),
        ]),
      },
    });
  });

  it("jp. の Claude に替えても、モデル ID だけで権限が決まる", () => {
    const { t: jp } = build(
      betaConfigFromEnv({
        ...env,
        BEDROCK_MODEL_GENERATE: "jp.anthropic.claude-sonnet-5-5",
        BEDROCK_REASONING_GENERATE: "low",
      }),
    );
    jp.app.hasResourceProperties("AWS::IAM::Policy", {
      PolicyDocument: {
        Statement: Match.arrayWith([
          Match.objectLike({
            Sid: "InvokeKaeriuchiModelsThroughJapanProfiles",
            Resource: [
              "arn:aws:bedrock:ap-northeast-1::foundation-model/anthropic.claude-sonnet-5-5",
              "arn:aws:bedrock:ap-northeast-3::foundation-model/anthropic.claude-sonnet-5-5",
            ],
          }),
        ]),
      },
    });
  });

  it("アプリの権限は、東京の決まったモデルの Bedrock と、この送信元の SES だけ", () => {
    t.app.hasResourceProperties("AWS::IAM::Policy", {
      PolicyDocument: {
        Statement: Match.arrayWith([
          Match.objectLike({
            Sid: "InvokeKaeriuchiModelsInTokyoOnly",
            Resource: [
              "arn:aws:bedrock:ap-northeast-1::foundation-model/anthropic.claude-sonnet-test-v1:0",
              "arn:aws:bedrock:ap-northeast-1::foundation-model/anthropic.claude-haiku-test-v1:0",
            ],
          }),
          Match.objectLike({
            Sid: "SendLoginMail",
            Condition: {
              StringEquals: { "ses:FromAddress": "login@kaeriuchi.example.jp" },
            },
          }),
        ]),
      },
    });
  });

  it("毎日 日本時間 3:17 に、削除の処理を動かす", () => {
    t.app.hasResourceProperties("AWS::Scheduler::Schedule", {
      ScheduleExpression: "cron(17 3 * * ? *)",
      ScheduleExpressionTimezone: "Asia/Tokyo",
    });
  });

  it("SES はサブドメインで確かめ、MAIL FROM と DMARC を付ける", () => {
    t.mail.hasResourceProperties("AWS::SES::EmailIdentity", {
      EmailIdentity: "kaeriuchi.example.jp",
      MailFromAttributes: { MailFromDomain: "mail.kaeriuchi.example.jp" },
    });
    t.mail.hasResourceProperties("AWS::Route53::RecordSet", {
      Name: "_dmarc.kaeriuchi.example.jp.",
      Type: "TXT",
    });
  });

  it("問い合わせ：support@ だけを受け取り、S3 に14日置き、運営者にだけ転送する", () => {
    t.mail.hasResourceProperties("AWS::Route53::RecordSet", {
      Name: "kaeriuchi.example.jp.",
      Type: "MX",
      ResourceRecords: ["10 inbound-smtp.ap-northeast-1.amazonaws.com"],
    });
    t.mail.hasResourceProperties("AWS::SES::ReceiptRule", {
      Rule: Match.objectLike({
        Enabled: true,
        Recipients: ["support@kaeriuchi.example.jp"],
        ScanEnabled: true,
        TlsPolicy: "Require",
        // 先に S3 に置いてから、転送を動かす
        Actions: [
          { S3Action: Match.objectLike({ ObjectKeyPrefix: "inbox/" }) },
          { LambdaAction: Match.objectLike({ InvocationType: "Event" }) },
        ],
      }),
    });
    t.mail.hasResourceProperties("AWS::S3::Bucket", {
      LifecycleConfiguration: {
        Rules: [Match.objectLike({ ExpirationInDays: 14, Status: "Enabled" })],
      },
      PublicAccessBlockConfiguration: Match.objectLike({
        BlockPublicPolicy: true,
      }),
    });
    t.mail.hasResourceProperties("AWS::IAM::Policy", {
      PolicyDocument: {
        Statement: Match.arrayWith([
          Match.objectLike({
            Sid: "ForwardToOperatorOnly",
            Action: ["ses:SendEmail", "ses:SendRawEmail"],
            Condition: {
              StringEquals: {
                "ses:FromAddress": "support@kaeriuchi.example.jp",
              },
              "ForAllValues:StringEquals": {
                "ses:Recipients": ["alerts@example.jp"],
              },
            },
          }),
        ]),
      },
    });
    // 転送に失敗したら知らせる
    t.ops.hasResourceProperties("AWS::CloudWatch::Alarm", {
      AlarmDescription: Match.stringLikeRegexp("問い合わせのメール"),
    });
  });

  it("AI の呼び出しの記録：30日で消える。書けるのは Bedrock だけで、アプリは読めない", () => {
    t.ops.hasResourceProperties("AWS::Logs::LogGroup", {
      LogGroupName: "/KaeriuchiBeta/ai-calls",
      RetentionInDays: 30,
    });
    t.ops.hasResourceProperties("AWS::IAM::Role", {
      AssumeRolePolicyDocument: {
        Statement: [
          Match.objectLike({
            Principal: { Service: "bedrock.amazonaws.com" },
            Condition: Match.objectLike({
              StringEquals: { "aws:SourceAccount": "123456789012" },
            }),
          }),
        ],
      },
    });
    t.ops.resourceCountIs("AWS::CloudFormation::CustomResource", 1);
    expect(JSON.stringify(t.app.toJSON())).not.toMatch(
      /logs:(GetLogEvents|FilterLogEvents|StartQuery)/,
    );
  });

  it("費用は月 20 USD（約3,000円）で知らせる", () => {
    t.ops.hasResourceProperties("AWS::Budgets::Budget", {
      Budget: Match.objectLike({
        BudgetLimit: { Amount: 20, Unit: "USD" },
        TimeUnit: "MONTHLY",
      }),
    });
  });

  it("プログラムの置き場所の名前は、GitHub のデプロイ用のロールが送れる名前と同じ。Lambda が読める", () => {
    t.code.hasResourceProperties("AWS::S3::Bucket", {
      BucketName: "kaeriuchibeta-code-123456789012",
      VersioningConfiguration: { Status: "Enabled" },
    });
    t.code.hasResourceProperties("AWS::S3::BucketPolicy", {
      PolicyDocument: {
        Statement: Match.arrayWith([
          Match.objectLike({
            Principal: { Service: "lambda.amazonaws.com" },
            Action: ["s3:GetObject", "s3:GetObjectVersion"],
          }),
        ]),
      },
    });
    const role = readFileSync("../aws/github-deploy-role.yaml", "utf8");
    // biome-ignore lint/suspicious/noTemplateCurlyInString: CloudFormation の書き方
    expect(role).toContain(":::kaeriuchibeta-code-${AWS::AccountId}/*\n");
  });

  it("β版のモデルの設定（beta.env）が、設定の確認を通る", () => {
    const models = parseEnv(readFileSync("beta.env", "utf8"));
    expect(Object.keys(models).every((k) => k.startsWith("BEDROCK_"))).toBe(
      true,
    );
    expect(() => betaConfigFromEnv({ ...env, ...models })).not.toThrow();
  });

  it.each(["zone", "cert", "code", "mail", "data", "app", "ops"] as const)(
    "スナップショット：%s",
    (name) => {
      // zip の中身の印（ハッシュ）は、鍵と見まちがえられるので残さない
      const json = JSON.stringify(t[name].toJSON()).replace(
        /[0-9a-f]{64}(?=\.zip)/g,
        "<hash>",
      );
      expect(JSON.parse(json)).toMatchSnapshot();
    },
  );
});

describe("消すとき（KAERIUCHI_ALLOW_DESTROY）", () => {
  it("普段は、プログラムの置き場所を消せない（表は上で確かめた）", () => {
    const { t } = build();
    t.code.hasResource("AWS::S3::Bucket", {
      DeletionPolicy: "RetainExceptOnCreate",
    });
  });

  it("消すときだけ守りを外す。バックアップも止めて、控えを残さない", () => {
    const { t } = build({
      allowDestroy: betaConfigFromEnv({
        ...env,
        KAERIUCHI_ALLOW_DESTROY: "true",
      }).allowDestroy,
    });
    t.data.allResources("AWS::DynamoDB::Table", {
      DeletionPolicy: "Delete",
      Properties: Match.objectLike({
        DeletionProtectionEnabled: false,
        PointInTimeRecoverySpecification: { PointInTimeRecoveryEnabled: false },
      }),
    });
    t.code.hasResource("AWS::S3::Bucket", { DeletionPolicy: "Delete" });
    t.code.resourceCountIs("Custom::S3AutoDeleteObjects", 1);
  });
});
