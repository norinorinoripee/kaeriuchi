import {
  CustomResource,
  Duration,
  RemovalPolicy,
  Stack,
  type StackProps,
} from "aws-cdk-lib";
import * as budgets from "aws-cdk-lib/aws-budgets";
import * as cloudwatch from "aws-cdk-lib/aws-cloudwatch";
import * as actions from "aws-cdk-lib/aws-cloudwatch-actions";
import * as iam from "aws-cdk-lib/aws-iam";
import * as lambda from "aws-cdk-lib/aws-lambda";
import * as logs from "aws-cdk-lib/aws-logs";
import * as sns from "aws-cdk-lib/aws-sns";
import * as subs from "aws-cdk-lib/aws-sns-subscriptions";
import type { Construct } from "constructs";
import { type EnvConfig, REGION } from "./config";

/**
 * Ops：費用の知らせ（AWS Budgets）・アラーム（メールで知らせる）・AI の呼び出しの記録。
 */
export class OpsStack extends Stack {
  constructor(
    scope: Construct,
    id: string,
    config: EnvConfig,
    app: { functionName: string; endpointName: string; purge: lambda.Function },
    mail: { forward: lambda.Function },
    props: StackProps,
  ) {
    super(scope, id, props);

    // 月の費用：実際に 80%・100%、見込みで 100% を超えたら知らせる
    const notify = (
      type: "ACTUAL" | "FORECASTED",
      threshold: number,
    ): budgets.CfnBudget.NotificationWithSubscribersProperty => ({
      notification: {
        notificationType: type,
        comparisonOperator: "GREATER_THAN",
        threshold,
        thresholdType: "PERCENTAGE",
      },
      subscribers: [{ subscriptionType: "EMAIL", address: config.alertEmail }],
    });
    new budgets.CfnBudget(this, "Budget", {
      budget: {
        budgetName: `${config.name}-monthly`,
        budgetType: "COST",
        timeUnit: "MONTHLY",
        budgetLimit: { amount: config.budgetUsd, unit: "USD" },
      },
      notificationsWithSubscribers: [
        notify("ACTUAL", 80),
        notify("ACTUAL", 100),
        notify("FORECASTED", 100),
      ],
    });

    const topic = new sns.Topic(this, "Alarms", {
      displayName: "kaeriuchi alarms",
      enforceSSL: true,
    });
    topic.addSubscription(new subs.EmailSubscription(config.alertEmail));
    const alarm = (
      id: string,
      metric: cloudwatch.IMetric,
      threshold: number,
      description: string,
      periods: Partial<cloudwatch.AlarmProps> = {
        evaluationPeriods: 3,
        datapointsToAlarm: 2,
      },
    ) =>
      new cloudwatch.Alarm(this, id, {
        metric,
        threshold,
        evaluationPeriods: 1,
        ...periods,
        comparisonOperator:
          cloudwatch.ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD,
        treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
        alarmDescription: description,
      }).addAlarmAction(new actions.SnsAction(topic));

    const web = (metricName: string) =>
      new cloudwatch.Metric({
        namespace: "AWS/Lambda/Web",
        metricName,
        dimensionsMap: {
          FunctionName: app.functionName,
          EndpointName: app.endpointName,
        },
        period: Duration.minutes(5),
        statistic: "Sum",
      });
    alarm(
      "App5xx",
      web("HTTPResponseStatusClass5XX"),
      10,
      "アプリの 5xx が5分に10回以上",
    );
    alarm(
      "AppFull",
      web("EndpointActiveEnvironmentThrottles"),
      1,
      "アプリを動かす箱の数が上限に達した（使われすぎ、または上限を上げる時期）",
    );
    alarm(
      "PurgeFailed",
      app.purge.metricErrors({ period: Duration.hours(1), statistic: "Sum" }),
      1,
      "毎日の削除が失敗した",
      { evaluationPeriods: 1 },
    );
    alarm(
      "SupportMailFailed",
      mail.forward.metricErrors({
        period: Duration.hours(1),
        statistic: "Sum",
      }),
      1,
      "問い合わせのメールを転送できなかった（もとのメールは S3 に14日残る・docs/deploy.md）",
      { evaluationPeriods: 1 },
    );
    this.aiInvocationLogs(config);
  }

  /**
   * AI に送った文章と答えを、30日だけ残す（写真は残さない・U2-PRIV-3）。
   * 設定はアカウントの東京リージョンに1つだけで、CDK の部品にないので、デプロイのときにプログラムで変える
   */
  private aiInvocationLogs(config: EnvConfig) {
    const group = new logs.LogGroup(this, "AiCalls", {
      logGroupName: `/${config.name}/ai-calls`,
      retention: logs.RetentionDays.ONE_MONTH,
      removalPolicy: RemovalPolicy.DESTROY,
    });
    const writer = new iam.Role(this, "AiCallsWriter", {
      description: "kaeriuchi: Bedrock writes its text-only invocation logs",
      assumedBy: new iam.ServicePrincipal("bedrock.amazonaws.com", {
        conditions: {
          StringEquals: { "aws:SourceAccount": this.account },
          ArnLike: {
            "aws:SourceArn": `arn:aws:bedrock:${REGION}:${this.account}:*`,
          },
        },
      }),
    });
    const stream = `arn:aws:logs:${REGION}:${this.account}:log-group:${group.logGroupName}:log-stream:aws/bedrock/modelinvocations`;
    writer.addToPolicy(
      new iam.PolicyStatement({
        actions: ["logs:CreateLogStream", "logs:PutLogEvents"],
        resources: [stream],
      }),
    );
    const setup = new lambda.Function(this, "AiLogging", {
      description: "kaeriuchi: keep Bedrock invocation logs text-only",
      runtime: lambda.Runtime.NODEJS_26_X,
      architecture: lambda.Architecture.ARM_64,
      handler: "index.handler",
      code: lambda.Code.fromAsset(config.aiLoggingDir),
      memorySize: 256,
      timeout: Duration.minutes(2),
      logGroup: new logs.LogGroup(this, "AiLoggingLogs", {
        retention: logs.RetentionDays.ONE_MONTH,
        removalPolicy: RemovalPolicy.DESTROY,
      }),
    });
    setup.addToRolePolicy(
      new iam.PolicyStatement({
        sid: "SetInvocationLogging",
        actions: [
          "bedrock:DeleteModelInvocationLoggingConfiguration",
          "bedrock:GetModelInvocationLoggingConfiguration",
          "bedrock:PutModelInvocationLoggingConfiguration",
        ],
        // アカウントに1つの設定なので、対象をしぼれない
        resources: ["*"],
      }),
    );
    setup.addToRolePolicy(
      new iam.PolicyStatement({
        sid: "HandWriterToBedrockOnly",
        actions: ["iam:PassRole"],
        resources: [writer.roleArn],
        conditions: {
          StringEquals: { "iam:PassedToService": "bedrock.amazonaws.com" },
        },
      }),
    );
    new CustomResource(this, "TextOnlyLogging", {
      serviceToken: setup.functionArn,
      serviceTimeout: Duration.minutes(5),
      properties: {
        LogGroupName: group.logGroupName,
        RoleArn: writer.roleArn,
      },
    }).node.addDependency(setup, writer);
  }
}
