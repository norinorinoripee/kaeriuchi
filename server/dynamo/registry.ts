import "server-only";
import type { Config } from "@/server/config";
import { connect, type Doc, familyConnections } from "./client";

/** DynamoDB の接続を1つだけ作り、ログインと同期で分け合う */
export interface Dynamo {
  doc: Doc;
  authTable: string;
  recordsTable: string;
  family: (guardianId: string) => Doc;
}

let cached: Dynamo | undefined;

export function getDynamo(config: Config): Dynamo {
  if (cached) return cached;
  const { DYNAMO_AUTH_TABLE: authTable, DYNAMO_RECORDS_TABLE: recordsTable } =
    config;
  if (!authTable || !recordsTable)
    throw new Error("DYNAMO_AUTH_TABLE と DYNAMO_RECORDS_TABLE が要ります");
  const opts = { region: config.AWS_REGION, endpoint: config.DYNAMO_ENDPOINT };
  const doc = connect(opts);
  const roleArn = config.DYNAMO_FAMILY_ROLE_ARN;
  cached = {
    doc,
    authTable,
    recordsTable,
    // 手元の DynamoDB には権限の仕組みがないので、同じ接続を使う（本番では必ず分ける・server/config.ts）
    family: roleArn ? familyConnections({ ...opts, roleArn }, doc) : () => doc,
  };
  return cached;
}
