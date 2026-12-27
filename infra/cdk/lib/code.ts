import {
  CfnOutput,
  Duration,
  RemovalPolicy,
  Stack,
  type StackProps,
} from "aws-cdk-lib";
import * as iam from "aws-cdk-lib/aws-iam";
import * as s3 from "aws-cdk-lib/aws-s3";
import type { Construct } from "constructs";
import type { EnvConfig } from "./config";

/**
 * Code：アプリのプログラム（zip）の置き場所（S3）。
 * アプリより先に zip を送れるように、別のスタックにする（docs/deploy.md）。
 * Lambda は動いている間もここから読むので、いま動いている版は消さない（古い版の片付けは scripts/deploy-beta.mjs）
 */
export class CodeStack extends Stack {
  readonly bucket: s3.Bucket;

  constructor(
    scope: Construct,
    id: string,
    config: EnvConfig,
    props: StackProps,
  ) {
    super(scope, id, props);
    this.bucket = new s3.Bucket(this, "Bucket", {
      // GitHub のデプロイ用のロールが、この名前だけに送れる（infra/aws/github-deploy-role.yaml）
      bucketName: `${config.name.toLowerCase()}-code-${config.account}`,
      // Lambda（Web Functions）が、版の番号でプログラムを指すため
      versioned: true,
      encryption: s3.BucketEncryption.S3_MANAGED,
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      objectOwnership: s3.ObjectOwnership.BUCKET_OWNER_ENFORCED,
      enforceSSL: true,
      // 消すときは、中のプログラムごと消す
      autoDeleteObjects: config.allowDestroy,
      removalPolicy: config.allowDestroy
        ? RemovalPolicy.DESTROY
        : RemovalPolicy.RETAIN_ON_UPDATE_OR_DELETE,
      lifecycleRules: [
        {
          id: "RemoveDeletedPackages",
          noncurrentVersionExpiration: Duration.days(7),
          expiredObjectDeleteMarker: true,
          abortIncompleteMultipartUploadAfter: Duration.days(1),
        },
      ],
    });
    this.bucket.addToResourcePolicy(
      new iam.PolicyStatement({
        sid: "LambdaReadsPackages",
        principals: [new iam.ServicePrincipal("lambda.amazonaws.com")],
        actions: ["s3:GetObject", "s3:GetObjectVersion"],
        resources: [this.bucket.arnForObjects("*")],
      }),
    );
    new CfnOutput(this, "BucketName", { value: this.bucket.bucketName });
  }
}
