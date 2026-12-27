import { Stack, type StackProps } from "aws-cdk-lib";
import * as acm from "aws-cdk-lib/aws-certificatemanager";
import type * as route53 from "aws-cdk-lib/aws-route53";
import type { Construct } from "constructs";
import type { EnvConfig } from "./config";

/**
 * Cert：HTTPS の証明書（無料）。CloudFront で使う証明書は、バージニア（us-east-1）に置く決まり。
 * DNS（Zone）で持ち主を確かめる
 */
export class CertStack extends Stack {
  readonly certificate: acm.Certificate;

  constructor(
    scope: Construct,
    id: string,
    config: EnvConfig,
    zone: route53.IPublicHostedZone,
    props: StackProps,
  ) {
    super(scope, id, props);
    this.certificate = new acm.Certificate(this, "Cert", {
      domainName: config.domain,
      validation: acm.CertificateValidation.fromDns(zone),
    });
  }
}
