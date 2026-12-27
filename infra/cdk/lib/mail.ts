import {
  CustomResource,
  Duration,
  RemovalPolicy,
  Stack,
  type StackProps,
} from "aws-cdk-lib";
import * as iam from "aws-cdk-lib/aws-iam";
import * as lambda from "aws-cdk-lib/aws-lambda";
import * as logs from "aws-cdk-lib/aws-logs";
import type * as route53 from "aws-cdk-lib/aws-route53";
import * as r53 from "aws-cdk-lib/aws-route53";
import * as s3 from "aws-cdk-lib/aws-s3";
import * as ses from "aws-cdk-lib/aws-ses";
import type { Construct } from "constructs";
import { type EnvConfig, REGION } from "./config";

/** 届いたメールを置くところ（S3 の中の名前の頭） */
const INBOX = "inbox/";

/**
 * Mail：ログイン用のメールの送信元と、問い合わせのメールの受け取り（SES）。
 * サブドメインを SES で確かめ（DKIM・Route 53 に自動で記録）、送信元のドメイン（MAIL FROM）と DMARC を設定する。
 * 「試しの状態」を外す申請は、手で行う（docs/deploy.md）
 */
export class MailStack extends Stack {
  readonly identity: ses.EmailIdentity;
  readonly configurationSet: ses.ConfigurationSet;
  readonly mailFrom: string;
  /** 問い合わせ先（2026-11-17 に決定） */
  readonly support: string;
  readonly forward: lambda.Function;

  constructor(
    scope: Construct,
    id: string,
    config: EnvConfig,
    zone: route53.IPublicHostedZone,
    props: StackProps,
  ) {
    super(scope, id, props);
    this.configurationSet = new ses.ConfigurationSet(this, "Config", {
      // 届かなかった・迷惑メールにされたアドレスには、送らない
      suppressionReasons: ses.SuppressionReasons.BOUNCES_AND_COMPLAINTS,
      sendingEnabled: true,
    });
    this.identity = new ses.EmailIdentity(this, "Identity", {
      identity: ses.Identity.publicHostedZone(zone),
      mailFromDomain: `mail.${config.domain}`,
      configurationSet: this.configurationSet,
    });
    // なりすましのメールを受け取った側で捨ててもらう（SPF は MAIL FROM、DKIM は SES の鍵でそろう）
    new r53.TxtRecord(this, "Dmarc", {
      zone,
      recordName: `_dmarc.${config.domain}`,
      values: ["v=DMARC1; p=quarantine; adkim=s; aspf=s"],
      ttl: Duration.hours(1),
    });
    this.mailFrom = `login@${config.domain}`;
    this.support = `support@${config.domain}`;
    this.forward = this.receiveSupportMail(config, zone);
  }

  /**
   * support@ に届いたメールを S3 に14日だけ置き、運営者のアドレス（知らせの宛先と同じ）に転送する。
   * ほかの宛先のメールは、SES が受け取らない
   */
  private receiveSupportMail(
    config: EnvConfig,
    zone: route53.IPublicHostedZone,
  ) {
    const ruleSetName = `${config.name}-inbound`;
    const ruleName = "support";
    const inbox = new s3.Bucket(this, "Inbox", {
      encryption: s3.BucketEncryption.S3_MANAGED,
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      objectOwnership: s3.ObjectOwnership.BUCKET_OWNER_ENFORCED,
      enforceSSL: true,
      removalPolicy: RemovalPolicy.RETAIN_ON_UPDATE_OR_DELETE,
      lifecycleRules: [
        {
          id: "KeepTwoWeeks",
          expiration: Duration.days(14),
          abortIncompleteMultipartUploadAfter: Duration.days(1),
        },
      ],
    });
    const writable = inbox.addToResourcePolicy(
      new iam.PolicyStatement({
        sid: "SesPutsSupportMail",
        principals: [new iam.ServicePrincipal("ses.amazonaws.com")],
        actions: ["s3:PutObject"],
        resources: [inbox.arnForObjects(`${INBOX}*`)],
        conditions: {
          StringEquals: {
            "aws:SourceAccount": this.account,
            "aws:SourceArn": `arn:aws:ses:${REGION}:${this.account}:receipt-rule-set/${ruleSetName}:receipt-rule/${ruleName}`,
          },
        },
      }),
    ).policyDependable;

    const forward = this.supportFunction(config, "Forward", {
      description: "kaeriuchi: forward support mail to the operator",
      // 添付の付いた大きいメール（40MB まで）を、書き直して送るため
      memorySize: 512,
      timeout: Duration.minutes(1),
      environment: {
        INBOX_BUCKET: inbox.bucketName,
        INBOX_PREFIX: INBOX,
        SUPPORT_EMAIL: this.support,
        FORWARD_TO: config.alertEmail,
      },
    });
    for (const statement of [
      new iam.PolicyStatement({
        sid: "ReadSupportMail",
        actions: ["s3:GetObject"],
        resources: [inbox.arnForObjects(`${INBOX}*`)],
      }),
      new iam.PolicyStatement({
        sid: "CountSupportMail",
        actions: ["s3:ListBucket"],
        resources: [inbox.bucketArn],
      }),
      // 送れるのは、support@ から運営者へだけ
      new iam.PolicyStatement({
        sid: "ForwardToOperatorOnly",
        // ヘッダーごと組み立てたメール（Raw）を送るには、SendRawEmail の許可も要る
        actions: ["ses:SendEmail", "ses:SendRawEmail"],
        resources: [
          this.identity.emailIdentityArn,
          this.formatArn({
            service: "ses",
            resource: "configuration-set",
            resourceName: this.configurationSet.configurationSetName,
          }),
        ],
        conditions: {
          StringEquals: { "ses:FromAddress": this.support },
          "ForAllValues:StringEquals": {
            "ses:Recipients": [config.alertEmail],
          },
        },
      }),
    ])
      forward.addToRolePolicy(statement);
    const callable = new lambda.CfnPermission(this, "SesCallsForward", {
      action: "lambda:InvokeFunction",
      functionName: forward.functionName,
      principal: "ses.amazonaws.com",
      sourceAccount: this.account,
      sourceArn: `arn:aws:ses:${REGION}:${this.account}:receipt-rule-set/${ruleSetName}:receipt-rule/${ruleName}`,
    });

    const ruleSet = new ses.CfnReceiptRuleSet(this, "Inbound", { ruleSetName });
    const rule = new ses.CfnReceiptRule(this, "SupportRule", {
      ruleSetName: ruleSet.ref,
      rule: {
        name: ruleName,
        enabled: true,
        recipients: [this.support],
        scanEnabled: true,
        tlsPolicy: "Require",
        actions: [
          {
            s3Action: { bucketName: inbox.bucketName, objectKeyPrefix: INBOX },
          },
          {
            lambdaAction: {
              functionArn: forward.functionArn,
              invocationType: "Event",
            },
          },
        ],
      },
    });
    // SES は、ルールを作るときに、置けるか・呼べるかを試す
    rule.node.addDependency(callable);
    if (writable) rule.node.addDependency(writable);

    // ルールは、作っただけでは使われない。ほかの用途の受け取りがあれば、替えずにデプロイを止める
    const activate = this.supportFunction(config, "Activate", {
      description: "kaeriuchi: start receiving support mail",
      memorySize: 256,
      timeout: Duration.seconds(30),
    });
    activate.addToRolePolicy(
      new iam.PolicyStatement({
        sid: "SwitchReceiving",
        actions: [
          "ses:DescribeActiveReceiptRuleSet",
          "ses:SetActiveReceiptRuleSet",
        ],
        // この2つは、対象をしぼれない
        resources: ["*"],
      }),
    );
    const receiving = new CustomResource(this, "Receiving", {
      serviceToken: activate.functionArn,
      serviceTimeout: Duration.minutes(5),
      properties: { RuleSetName: ruleSetName },
    });
    receiving.node.addDependency(rule, activate);

    new r53.MxRecord(this, "Mx", {
      zone,
      values: [
        { priority: 10, hostName: `inbound-smtp.${REGION}.amazonaws.com` },
      ],
      ttl: Duration.hours(1),
    }).node.addDependency(receiving);
    return forward;
  }

  private supportFunction(
    config: EnvConfig,
    id: "Forward" | "Activate",
    props: Pick<
      lambda.FunctionProps,
      "description" | "memorySize" | "timeout" | "environment"
    >,
  ) {
    return new lambda.Function(this, id, {
      ...props,
      runtime: lambda.Runtime.NODEJS_26_X,
      architecture: lambda.Architecture.ARM_64,
      handler: `index.${id.toLowerCase()}`,
      code: lambda.Code.fromAsset(config.supportDir),
      logGroup: new logs.LogGroup(this, `${id}Logs`, {
        retention: logs.RetentionDays.ONE_MONTH,
        removalPolicy: RemovalPolicy.DESTROY,
      }),
    });
  }
}
