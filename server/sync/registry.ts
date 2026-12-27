import "server-only";
import { getConfig } from "@/server/config";
import { getDynamo } from "@/server/dynamo/registry";
import { DynamoSyncStore } from "./dynamo";
import { MemorySyncStore } from "./memory";
import { SyncService } from "./service";
import type { SyncStore } from "./store";

/**
 * 同期の仕組みを、設定から1つだけ作る（U8）。
 * SYNC_STORE=memory はメモリ（開発・テスト）、dynamo は DynamoDB
 */
let cached: SyncService | undefined;
let store: SyncStore | undefined;

export function getSync(): SyncService {
  if (cached) return cached;
  const config = getConfig();
  if (!store && config.SYNC_STORE === "dynamo") {
    const { doc, recordsTable: table, family } = getDynamo(config);
    store = new DynamoSyncStore({ doc, table, family });
  }
  store ??= new MemorySyncStore();
  cached = new SyncService(store);
  return cached;
}

/** テスト用 */
export function resetSyncForTesting(next?: SyncStore) {
  cached = undefined;
  store = next;
}
