import "server-only";
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { fromTemporaryCredentials } from "@aws-sdk/credential-providers";
import { DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";

/**
 * DynamoDB の接続（U8）。通信は TLS、保存は AWS の鍵で暗号化される（U8-PRIV-3）。
 * 表の形は tables.json（AWS の構成とテストで同じものを使う）。
 */

export type Doc = DynamoDBDocumentClient;

export interface DynamoOptions {
  region: string;
  /** 手元で動かす DynamoDB（テスト・開発だけ） */
  endpoint?: string;
}

const LOCAL_KEYS = { accessKeyId: "local", secretAccessKey: "local" };

const wrap = (client: DynamoDBClient): Doc =>
  DynamoDBDocumentClient.from(client, {
    marshallOptions: { removeUndefinedValues: true },
  });

export function connect({ region, endpoint }: DynamoOptions): Doc {
  return wrap(
    new DynamoDBClient({
      region,
      ...(endpoint ? { endpoint, credentials: LOCAL_KEYS } : {}),
    }),
  );
}

/** 覚えておく家庭の数の上限（古いものから忘れる） */
const MAX_FAMILIES = 200;

/**
 * 家庭ごとの接続（U8-SEC-4）。
 * 保護者の ID の印（guardian）を付けた、短い時間だけの権限で入る。その権限で触れるのは、その家庭の記録だけ
 * （AWS の側で止める。プログラムにまちがいがあっても、ほかの家庭の記録は読めない・書けない）
 */
export function familyConnections(
  opts: DynamoOptions & { roleArn: string },
  base: Doc,
): (guardianId: string) => Doc {
  const cache = new Map<string, Doc>();
  // 通信のつなぎ口は、もとの接続と分け合う
  const { requestHandler } = base.config;
  return (guardianId) => {
    const hit = cache.get(guardianId);
    if (hit) {
      cache.delete(guardianId);
      cache.set(guardianId, hit);
      return hit;
    }
    const doc = wrap(
      new DynamoDBClient({
        region: opts.region,
        requestHandler,
        credentials: fromTemporaryCredentials({
          params: {
            RoleArn: opts.roleArn,
            RoleSessionName: "family",
            DurationSeconds: 3600,
            Tags: [{ Key: "guardian", Value: guardianId }],
          },
          clientConfig: { region: opts.region },
        }),
      }),
    );
    cache.set(guardianId, doc);
    if (cache.size > MAX_FAMILIES)
      cache.delete(cache.keys().next().value as string);
    return doc;
  };
}

/** 条件に合わずに書かれなかったか */
export const isConditionFailed = (e: unknown) =>
  (e as { name?: string })?.name === "ConditionalCheckFailedException";

/** ミリ秒の時刻を、自動で消す時刻（TTL・秒）にする */
export const ttl = (ms: number) => Math.ceil(ms / 1000);
