/**
 * 受け取りの決まり（SES の受信ルールセット）を、使う状態にする。
 * 使えるのは、アカウントで1つだけ。ほかの用途のものが使われていたら、替えずに止める
 */
export interface RuleSets {
  /** いま使われているものの名前。なければ undefined */
  active(): Promise<string | undefined>;
  /** undefined なら、受け取りを止める */
  use(name: string | undefined): Promise<void>;
}

export async function setReceiving(
  request: "Create" | "Update" | "Delete",
  name: string,
  sets: RuleSets,
): Promise<void> {
  const active = await sets.active();
  if (request === "Delete") {
    if (active === name) await sets.use(undefined);
    return;
  }
  if (active === name) return;
  if (active)
    throw new Error(
      "このアカウントでは、別の受信ルールセットが使われています。替えると、そちらのメールが届かなくなるので止めました",
    );
  await sets.use(name);
}
