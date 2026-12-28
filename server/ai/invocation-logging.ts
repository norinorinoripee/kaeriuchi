import type { LoggingConfig } from "@aws-sdk/client-bedrock";

/**
 * AI の呼び出しの記録（Bedrock の invocation logging）を、文章だけ残す設定にする（U2-PRIV-3）。
 * 設定は、アカウントの東京リージョンに1つだけ。ほかの用途の記録があれば、替えずに止める
 */
export interface LoggingApi {
  current(): Promise<LoggingConfig | undefined>;
  put(config: LoggingConfig): Promise<void>;
  remove(): Promise<void>;
}

/** 写真・音声・動画は残さない。書かないと「残す」になる項目があるので、全部書く */
export const textOnly = (
  logGroupName: string,
  roleArn: string,
): LoggingConfig => ({
  cloudWatchConfig: { logGroupName, roleArn },
  textDataDeliveryEnabled: true,
  imageDataDeliveryEnabled: false,
  embeddingDataDeliveryEnabled: false,
  videoDataDeliveryEnabled: false,
  audioDataDeliveryEnabled: false,
});

/** 作ったばかりの権限が、行きわたるまで待つ */
const TRIES = 6;
const WAIT_MS = 10_000;

export async function setLogging(
  request: "Create" | "Update" | "Delete",
  wanted: { logGroupName: string; roleArn: string },
  api: LoggingApi,
  sleep = (ms: number) => new Promise<void>((ok) => setTimeout(ok, ms)),
): Promise<void> {
  const current = await api.current();
  const group = current?.cloudWatchConfig?.logGroupName;
  const bucket = current?.s3Config?.bucketName;
  const ours = group === wanted.logGroupName && !bucket;
  if (request === "Delete") {
    if (ours) await api.remove();
    return;
  }
  if ((group || bucket) && !ours)
    throw new Error(
      "このアカウントの東京リージョンでは、AI の呼び出しの記録が、別の場所に残る設定になっています。ほかの用途のものかもしれないので、替えずに止めました",
    );
  for (let i = 1; ; i++) {
    try {
      await api.put(textOnly(wanted.logGroupName, wanted.roleArn));
      break;
    } catch (e) {
      if (i >= TRIES || (e as Error).name !== "ValidationException") throw e;
      await sleep(WAIT_MS);
    }
  }
  // 写真が残る設定になっていないことを、読み直して確かめる
  const now = await api.current();
  if (now?.imageDataDeliveryEnabled !== false) {
    await api.remove();
    throw new Error("写真を残さない設定にできなかったので、記録を止めました");
  }
}
