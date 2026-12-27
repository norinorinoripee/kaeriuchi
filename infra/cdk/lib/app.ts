import {
  CfnOutput,
  Duration,
  RemovalPolicy,
  Stack,
  type StackProps,
  TimeZone,
} from "aws-cdk-lib";
import type * as acm from "aws-cdk-lib/aws-certificatemanager";
import * as cloudfront from "aws-cdk-lib/aws-cloudfront";
import * as origins from "aws-cdk-lib/aws-cloudfront-origins";
import type * as dynamodb from "aws-cdk-lib/aws-dynamodb";
import * as iam from "aws-cdk-lib/aws-iam";
import * as lambda from "aws-cdk-lib/aws-lambda";
import * as logs from "aws-cdk-lib/aws-logs";
import * as route53 from "aws-cdk-lib/aws-route53";
import * as targets from "aws-cdk-lib/aws-route53-targets";
import type * as s3 from "aws-cdk-lib/aws-s3";
import * as scheduler from "aws-cdk-lib/aws-scheduler";
import * as schedulerTargets from "aws-cdk-lib/aws-scheduler-targets";
import type * as ses from "aws-cdk-lib/aws-ses";
import type { Construct } from "constructs";
import { type EnvConfig, JP_REGIONS, REGION } from "./config";
import { SEQ_INDEX } from "./data";

/** アプリに渡す、接続元の番号のヘッダー（server/auth/http.ts の CLIENT_IP_HEADER と同じ） */
export const CLIENT_IP_HEADER = "x-kaeriuchi-client-ip";
/** 待ち時間の上限。AI の問題づくり（最長45秒）より長くする */
const TIMEOUT = Duration.seconds(60);
const ENDPOINT = "live";

export interface AppDeps {
  code: s3.IBucket;
  zone: route53.IPublicHostedZone;
  certificate: acm.ICertificate;
  tables: { auth: dynamodb.ITable; records: dynamodb.ITable };
  mail: {
    identity: ses.IEmailIdentity;
    configurationSet: ses.IConfigurationSet;
    mailFrom: string;
    support: string;
  };
}

/**
 * App：CloudFront（HTTPS の入口）・Lambda（Web Functions。アプリ）・毎日の削除・それぞれの権限。
 * - アプリは、使われているときだけ動く（使われなければ0円）
 * - アプリに直接はつなげない。CloudFront が署名したものだけを通す（OAC）
 * - 学習の記録には、家庭ごとの印を付けた短い時間だけの権限（FamilyRole）でしか触れない（U8-SEC-4）
 */
export class AppStack extends Stack {
  readonly functionName: string;
  readonly endpointName = ENDPOINT;
  readonly purge: lambda.Function;

  constructor(
    scope: Construct,
    id: string,
    config: EnvConfig,
    deps: AppDeps,
    props: StackProps,
  ) {
    super(scope, id, props);
    this.functionName = `${config.name}-web`;

    // ログは30日。Lambda が作る前に、残す日数を決めて作っておく（.local は Lambda が途中で使う）
    const logGroupName = `/aws/lambda/web/${this.functionName}`;
    const logGroups = [
      ["WebLogs", logGroupName],
      ["WebLogsLocal", `${logGroupName}.local`],
    ].map(
      ([logId, name]) =>
        new logs.LogGroup(this, logId, {
          logGroupName: name,
          retention: logs.RetentionDays.ONE_MONTH,
          removalPolicy: RemovalPolicy.DESTROY,
        }),
    );

    const role = new iam.Role(this, "WebRole", {
      assumedBy: new iam.ServicePrincipal("lambda.amazonaws.com"),
      description: "kaeriuchi app: Bedrock (Japan only), SES and its tables",
    });
    this.allowBedrock(role, config);
    role.addToPolicy(
      new iam.PolicyStatement({
        sid: "SendLoginMail",
        actions: ["ses:SendEmail"],
        resources: [
          deps.mail.identity.emailIdentityArn,
          this.formatArn({
            service: "ses",
            resource: "configuration-set",
            resourceName: deps.mail.configurationSet.configurationSetName,
          }),
        ],
        conditions: {
          StringEquals: { "ses:FromAddress": deps.mail.mailFrom },
        },
      }),
    );
    role.addToPolicy(
      new iam.PolicyStatement({
        sid: "WriteOwnLogs",
        actions: ["logs:CreateLogStream", "logs:PutLogEvents"],
        resources: logGroups.map((g) => g.logGroupArn),
      }),
    );
    // ログインの表：値で1つずつ読み書きする（表の全体を見る権限はない）
    role.addToPolicy(
      new iam.PolicyStatement({
        sid: "UseAuthTable",
        actions: [
          "dynamodb:BatchGetItem",
          "dynamodb:DeleteItem",
          "dynamodb:GetItem",
          "dynamodb:PutItem",
          "dynamodb:Query",
          "dynamodb:UpdateItem",
        ],
        resources: [deps.tables.auth.tableArn],
      }),
    );
    const familyRole = this.familyRole(role, deps.tables.records);

    const web = new lambda.CfnWebFunction(this, "Web", {
      functionName: this.functionName,
    });
    const revision = new lambda.CfnWebFunctionRevision(this, "Revision", {
      functionName: web.ref,
      description: `git ${config.version}`,
      buildConfig: {
        codeConfig: {
          s3Object: {
            bucket: deps.code.bucketName,
            key: config.code.key,
            versionId: config.code.versionId,
          },
        },
        runtimeConfig: { runtime: "nodejs26.x" },
      },
      serviceConfig: {
        executionRoleArn: role.roleArn,
        timeoutSeconds: TIMEOUT.toSeconds(),
        telemetryConfig: { loggingConfig: { logGroup: logGroupName } },
        environmentVariables: {
          NODE_ENV: "production",
          NEXT_TELEMETRY_DISABLED: "1",
          GIT_SHA: config.version,
          APP_ENV: "production",
          APP_URL: `https://${config.domain}`,
          AI_PROVIDER: "bedrock",
          SYNC_STORE: "dynamo",
          DYNAMO_AUTH_TABLE: deps.tables.auth.tableName,
          DYNAMO_RECORDS_TABLE: deps.tables.records.tableName,
          DYNAMO_FAMILY_ROLE_ARN: familyRole.roleArn,
          AUTH_PROVIDER: "native",
          MAIL_FROM: deps.mail.mailFrom,
          OPERATOR_NAME: config.operatorName,
          // 問い合わせは、サブドメインの専用のアドレス（2026-11-17 に決定）
          SUPPORT_EMAIL: deps.mail.support,
          BEDROCK_MODEL_ANALYZE: config.bedrockModels.analyze,
          BEDROCK_MODEL_GENERATE: config.bedrockModels.generate,
          BEDROCK_MODEL_VERIFY: config.bedrockModels.verify,
          BEDROCK_MODEL_GRADE: config.bedrockModels.grade,
          BEDROCK_REASONING_ANALYZE: config.bedrockReasoning.analyze,
          BEDROCK_REASONING_GENERATE: config.bedrockReasoning.generate,
          BEDROCK_REASONING_VERIFY: config.bedrockReasoning.verify,
          BEDROCK_REASONING_GRADE: config.bedrockReasoning.grade,
        },
      },
    });
    // 権限とログの置き場所ができてから、動かし始める
    revision.node.addDependency(role, familyRole, ...logGroups);
    const endpoint = new lambda.CfnWebFunctionEndpoint(this, "Endpoint", {
      functionName: web.ref,
      endpointName: ENDPOINT,
      endpointType: "HomeRegion",
      // 署名のないものは通さない
      authType: "IamAuth",
      revisionWeights: [{ revisionId: revision.attrRevisionId, weight: 100 }],
      scalingConfig: { maxEnvironments: config.maxEnvironments },
    });

    const distribution = this.distribution(config, deps, endpoint);
    new lambda.CfnResourcePolicy(this, "OnlyFromCloudFront", {
      resourceArn: web.attrFunctionArn,
      policyDocument: {
        Version: "2012-10-17",
        Statement: [
          {
            Sid: "AllowThisDistribution",
            Effect: "Allow",
            Principal: { Service: "cloudfront.amazonaws.com" },
            Action: "lambda:InvokeWebFunctionEndpoint",
            Resource: endpoint.attrEndpointArn,
            Condition: {
              StringEquals: { "aws:SourceArn": distribution.distributionArn },
            },
          },
        ],
      },
    });
    new route53.ARecord(this, "Alias", {
      zone: deps.zone,
      target: route53.RecordTarget.fromAlias(
        new targets.CloudFrontTarget(distribution),
      ),
    });

    this.purge = this.dailyPurge(config, deps.tables);

    new CfnOutput(this, "Url", { value: `https://${config.domain}` });
  }

  /** 日本の中（東京・大阪）の、決まったモデルだけ */
  private allowBedrock(role: iam.Role, config: EnvConfig) {
    const models = [...new Set(Object.values(config.bedrockModels))];
    const invoke = [
      "bedrock:InvokeModel",
      "bedrock:InvokeModelWithResponseStream",
    ];
    const tokyoModels = models.filter((m) => !m.startsWith("jp."));
    if (tokyoModels.length > 0)
      role.addToPolicy(
        new iam.PolicyStatement({
          sid: "InvokeKaeriuchiModelsInTokyoOnly",
          actions: invoke,
          resources: tokyoModels.map(
            (m) => `arn:aws:bedrock:${REGION}::foundation-model/${m}`,
          ),
        }),
      );
    // "jp."：プロファイルと、その先の東京・大阪のモデルの両方の許可が要る。
    // モデルは、このプロファイルを通したときだけ呼べる
    const jpModels = models.filter((m) => m.startsWith("jp."));
    if (jpModels.length > 0) {
      const profiles = jpModels.map(
        (m) =>
          `arn:aws:bedrock:${REGION}:${this.account}:inference-profile/${m}`,
      );
      role.addToPolicy(
        new iam.PolicyStatement({
          sid: "InvokeKaeriuchiJapanProfiles",
          actions: invoke,
          resources: profiles,
        }),
      );
      role.addToPolicy(
        new iam.PolicyStatement({
          sid: "InvokeKaeriuchiModelsThroughJapanProfiles",
          actions: invoke,
          resources: jpModels.flatMap((m) =>
            JP_REGIONS.map(
              (r) =>
                `arn:aws:bedrock:${r}::foundation-model/${m.slice("jp.".length)}`,
            ),
          ),
          conditions: {
            StringEquals: { "bedrock:InferenceProfileArn": profiles },
          },
        }),
      );
    }
    role.addToPolicy(
      new iam.PolicyStatement({
        sid: "ReadInvocationLoggingSettings",
        actions: ["bedrock:GetModelInvocationLoggingConfiguration"],
        resources: ["*"],
      }),
    );
    role.addToPolicy(
      new iam.PolicyStatement({
        sid: "ReadInvocationLogRetention",
        actions: ["logs:DescribeLogGroups"],
        resources: [`arn:aws:logs:${REGION}:${this.account}:log-group:*`],
      }),
    );
  }

  /**
   * 1つの家庭の記録だけに触れるロール。
   * アプリは、ログインした保護者の ID を印（guardian）に付けて、このロールになる。
   * 印と同じ家庭の行のほかは、AWS が断る（アプリにまちがいがあっても、ほかの家庭の記録は読めない・書けない）
   */
  private familyRole(web: iam.Role, records: dynamodb.ITable) {
    const role = new iam.Role(this, "FamilyRole", {
      assumedBy: new iam.ArnPrincipal(web.roleArn)
        .withConditions({
          StringLike: { "aws:RequestTag/guardian": "?*" },
          "ForAllValues:StringEquals": { "aws:TagKeys": ["guardian"] },
        })
        .withSessionTags(),
      description: "kaeriuchi: learning records of one family only",
      maxSessionDuration: Duration.hours(1),
    });
    role.addToPolicy(
      new iam.PolicyStatement({
        sid: "OnlyThisFamily",
        actions: [
          "dynamodb:BatchWriteItem",
          "dynamodb:DeleteItem",
          "dynamodb:GetItem",
          "dynamodb:PutItem",
          "dynamodb:Query",
          "dynamodb:UpdateItem",
        ],
        resources: [records.tableArn, `${records.tableArn}/index/${SEQ_INDEX}`],
        conditions: {
          "ForAllValues:StringEquals": {
            // biome-ignore lint/suspicious/noTemplateCurlyInString: IAM が、印の値に置きかえる
            "dynamodb:LeadingKeys": ["${aws:PrincipalTag/guardian}"],
          },
          // 鍵を指定しない読み方は、上の条件を素通りするので断る
          Null: { "dynamodb:LeadingKeys": "false" },
        },
      }),
    );
    web.addToPolicy(
      new iam.PolicyStatement({
        sid: "BecomeOneFamily",
        actions: ["sts:AssumeRole", "sts:TagSession"],
        resources: [role.roleArn],
      }),
    );
    return role;
  }

  private distribution(
    config: EnvConfig,
    deps: AppDeps,
    endpoint: lambda.CfnWebFunctionEndpoint,
  ) {
    const oac = new cloudfront.CfnOriginAccessControl(this, "Oac", {
      originAccessControlConfig: {
        name: this.functionName,
        originAccessControlOriginType: "lambda",
        signingBehavior: "always-amz-auth",
        signingProtocol: "sigv4",
      },
    });
    const origin = new origins.HttpOrigin(endpoint.attrDomainName, {
      protocolPolicy: cloudfront.OriginProtocolPolicy.HTTPS_ONLY,
      originSslProtocols: [cloudfront.OriginSslPolicy.TLS_V1_2],
      readTimeout: TIMEOUT,
      keepaliveTimeout: Duration.seconds(5),
      originAccessControlId: oac.attrId,
    });
    // 接続元の番号を、CloudFront が見た本当の値に書きなおす（相手が同じ名前のヘッダーを送ってきても使わない）
    const clientIp = new cloudfront.Function(this, "ClientIp", {
      runtime: cloudfront.FunctionRuntime.JS_2_0,
      comment: "kaeriuchi: tell the app the real client address",
      code: cloudfront.FunctionCode.fromInline(
        `function handler(event) {
  event.request.headers["${CLIENT_IP_HEADER}"] = { value: event.viewer.ip };
  return event.request;
}`,
      ),
    });
    const common = {
      origin,
      viewerProtocolPolicy: cloudfront.ViewerProtocolPolicy.REDIRECT_TO_HTTPS,
    };
    const distribution = new cloudfront.Distribution(this, "Cdn", {
      comment: "kaeriuchi",
      domainNames: [config.domain],
      certificate: deps.certificate,
      minimumProtocolVersion: cloudfront.SecurityPolicyProtocol.TLS_V1_2_2021,
      httpVersion: cloudfront.HttpVersion.HTTP2_AND_3,
      // 日本の拠点が入る、安いほうの範囲
      priceClass: cloudfront.PriceClass.PRICE_CLASS_200,
      // 回数の制限は接続元の番号で数える。IPv6 は1人が番号を変え放題なので使わない
      enableIpv6: false,
      // 画面と API：毎回アプリに聞く（家庭の記録を CloudFront に残さない）
      defaultBehavior: {
        ...common,
        allowedMethods: cloudfront.AllowedMethods.ALLOW_ALL,
        cachePolicy: cloudfront.CachePolicy.CACHING_DISABLED,
        originRequestPolicy:
          cloudfront.OriginRequestPolicy.ALL_VIEWER_EXCEPT_HOST_HEADER,
        functionAssociations: [
          {
            function: clientIp,
            eventType: cloudfront.FunctionEventType.VIEWER_REQUEST,
          },
        ],
      },
      // 名前に中身の印が入った部品（誰が見ても同じもの）だけ、CloudFront に覚えさせる
      additionalBehaviors: {
        "/_next/static/*": {
          ...common,
          cachePolicy: cloudfront.CachePolicy.CACHING_OPTIMIZED,
        },
      },
    });
    return distribution;
  }

  /** 毎日1回の削除（U8-PRIV-2）。日本時間 3:17。アプリとは別の権限で動く */
  private dailyPurge(config: EnvConfig, tables: AppDeps["tables"]) {
    const purge = new lambda.Function(this, "Purge", {
      description: "kaeriuchi: purge records deleted 7+ days ago",
      runtime: lambda.Runtime.NODEJS_26_X,
      architecture: lambda.Architecture.ARM_64,
      handler: "index.handler",
      code: lambda.Code.fromAsset(config.purgeDir),
      memorySize: 512,
      timeout: Duration.minutes(15),
      logGroup: new logs.LogGroup(this, "PurgeLogs", {
        retention: logs.RetentionDays.ONE_MONTH,
        removalPolicy: RemovalPolicy.DESTROY,
      }),
      environment: {
        DYNAMO_AUTH_TABLE: tables.auth.tableName,
        DYNAMO_RECORDS_TABLE: tables.records.tableName,
      },
    });
    purge.addToRolePolicy(
      new iam.PolicyStatement({
        sid: "FindAndDelete",
        actions: [
          "dynamodb:BatchWriteItem",
          "dynamodb:DeleteItem",
          "dynamodb:GetItem",
          "dynamodb:Query",
          "dynamodb:Scan",
          "dynamodb:UpdateItem",
        ],
        resources: [tables.auth.tableArn, tables.records.tableArn],
      }),
    );
    new scheduler.Schedule(this, "PurgeDaily", {
      description: "kaeriuchi: daily purge",
      schedule: scheduler.ScheduleExpression.cron({
        minute: "17",
        hour: "3",
        timeZone: TimeZone.ASIA_TOKYO,
      }),
      target: new schedulerTargets.LambdaInvoke(purge, { retryAttempts: 3 }),
    });
    return purge;
  }
}
