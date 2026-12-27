import { DynamoAuthStore } from "@/server/auth/dynamo";
import { connect } from "@/server/dynamo/client";
import { purge } from "@/server/purge";
import { DynamoSyncStore } from "@/server/sync/dynamo";
import { SyncService } from "@/server/sync/service";

/**
 * 毎日の削除の Lambda（infra/cdk/lib/app.ts が、日本時間 3:17 に動かす）。
 * アプリとは別の権限（表の全体を見て、消す）で動く
 */
const need = (key: string) => {
  const v = process.env[key];
  if (!v) throw new Error(`${key} がありません`);
  return v;
};

export async function handler() {
  const doc = connect({
    region: process.env.AWS_REGION ?? "ap-northeast-1",
    endpoint: process.env.DYNAMO_ENDPOINT || undefined,
  });
  const records = new DynamoSyncStore({
    doc,
    table: need("DYNAMO_RECORDS_TABLE"),
    family: () => doc,
  });
  const result = await purge({
    sync: new SyncService(records),
    auth: new DynamoAuthStore({
      doc,
      table: need("DYNAMO_AUTH_TABLE"),
      deleteRecords: (id) => records.deleteFamily(id),
    }),
  });
  console.log(JSON.stringify({ level: "info", event: "purge", ...result }));
  return result;
}
