import "server-only";
import { ACCOUNT_UNDO_MS } from "@/server/auth/service";
import type { SyncService } from "@/server/sync/service";

/**
 * 毎日1回の削除（U8-PRIV-2）。削除の印から7日たった記録、作ってから1年たった報告・採点し直し、
 * アカウントを消して7日たった保護者を、本当に消す。消した数だけを返す（中身は残さない）。
 * 期限の切れたログインの値は、DynamoDB が自動で消す（TTL）
 */
export async function purge(deps: {
  sync: SyncService;
  auth: { purgeGuardians(beforeMs: number): Promise<number> };
  now?: () => number;
}): Promise<{ records: number; guardians: number }> {
  const now = (deps.now ?? Date.now)();
  const guardians = await deps.auth.purgeGuardians(now - ACCOUNT_UNDO_MS);
  return { records: await deps.sync.purge(), guardians };
}
