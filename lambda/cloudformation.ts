/**
 * CDK の部品にない設定を、デプロイの中で変えるときの受け答え（CloudFormation のカスタムリソース）。
 * 失敗の理由は、公開の実行の記録に出る。番号などは scripts/deploy-beta.mjs が伏せる
 */
export interface CloudFormationEvent<Properties> {
  RequestType: "Create" | "Update" | "Delete";
  ResponseURL: string;
  StackId: string;
  RequestId: string;
  LogicalResourceId: string;
  ResourceProperties: Properties;
}

export async function answer<P>(
  event: CloudFormationEvent<P>,
  id: string,
  work: () => Promise<void>,
): Promise<void> {
  let failed: string | undefined;
  try {
    await work();
  } catch (e) {
    failed = (e instanceof Error && e.message) || "設定を変えられませんでした";
  }
  // CloudFormation は、この返事が来るまで待つ
  const res = await fetch(event.ResponseURL, {
    method: "PUT",
    body: JSON.stringify({
      Status: failed ? "FAILED" : "SUCCESS",
      Reason: failed,
      PhysicalResourceId: id,
      StackId: event.StackId,
      RequestId: event.RequestId,
      LogicalResourceId: event.LogicalResourceId,
    }),
  });
  if (!res.ok) throw new Error(`返事を送れませんでした（${res.status}）`);
}
