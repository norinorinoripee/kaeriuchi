import { RemovalPolicy, Stack, type StackProps } from "aws-cdk-lib";
import * as dynamodb from "aws-cdk-lib/aws-dynamodb";
import type { Construct } from "constructs";
import type { EnvConfig } from "./config";

/** 通し番号の順に読むための索引（server/dynamo/tables.json と同じ） */
export const SEQ_INDEX = "bySeq";

/**
 * Data：DynamoDB の2つの表（使った分だけの料金。使わなければ、ほぼ0円）。
 * - Auth：ログイン（保護者・セッション・パスキー・1回きりの値・回数の制限）
 * - Records：同期した学習の記録。家庭（保護者の ID）ごとに分けて置く
 * 保存は暗号化され（AWS の鍵・無料）、期限の切れたものは自動で消える（TTL）。
 * バックアップは、7日のうちのどの時点にも戻せる形（東京リージョンの中だけ・U8-PRIV-3）。
 */
export class DataStack extends Stack {
  readonly auth: dynamodb.Table;
  readonly records: dynamodb.Table;

  constructor(
    scope: Construct,
    id: string,
    config: EnvConfig,
    props: StackProps,
  ) {
    super(scope, id, props);
    const table = (tableId: string) =>
      new dynamodb.Table(this, tableId, {
        partitionKey: { name: "pk", type: dynamodb.AttributeType.STRING },
        sortKey: { name: "sk", type: dynamodb.AttributeType.STRING },
        billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
        timeToLiveAttribute: "expires",
        // 消すときはバックアップも止める（つけたまま消すと、AWS が控えを35日残すため）
        pointInTimeRecoverySpecification: config.allowDestroy
          ? { pointInTimeRecoveryEnabled: false }
          : { pointInTimeRecoveryEnabled: true, recoveryPeriodInDays: 7 },
        deletionProtection: !config.allowDestroy,
        removalPolicy: config.allowDestroy
          ? RemovalPolicy.DESTROY
          : RemovalPolicy.RETAIN_ON_UPDATE_OR_DELETE,
      });
    this.auth = table("Auth");
    this.records = table("Records");
    this.records.addLocalSecondaryIndex({
      indexName: SEQ_INDEX,
      sortKey: { name: "seq", type: dynamodb.AttributeType.NUMBER },
      projectionType: dynamodb.ProjectionType.ALL,
    });
  }
}
