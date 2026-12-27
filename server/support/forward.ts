import { forwardedMessage, type Verdicts } from "./message";

/** 24時間に転送する数の上限。大量に送りつけられても、ログインのメールを送る枠を使い切らないため */
export const DAILY_LIMIT = 50;
const DAY_MS = 24 * 60 * 60 * 1000;

export interface Incoming {
  messageId: string;
  verdicts: Verdicts & { virus?: string };
}

export interface ForwardDeps {
  support: string;
  to: string;
  /** 受け取ったメールの、届いた時刻の一覧。多すぎて数えきれなければ null */
  receivedTimes(): Promise<number[] | null>;
  read(messageId: string): Promise<Uint8Array>;
  send(message: Uint8Array): Promise<void>;
  now?: () => number;
}

/**
 * 1通を転送する。ウイルスが見つかったものは送らない。
 * 送れないときは失敗にする：Lambda が2回やり直し、それでもだめならアラームで知らせる（もとのメールは14日残る）
 */
export async function forward(
  mail: Incoming,
  deps: ForwardDeps,
): Promise<"sent" | "virus"> {
  if (mail.verdicts.virus === "FAIL") return "virus";
  const times = await deps.receivedTimes();
  const since = (deps.now ?? Date.now)() - DAY_MS;
  if (!times || times.filter((t) => t > since).length > DAILY_LIMIT)
    throw new Error("24時間に届いたメールが多すぎるので、転送を止めています");
  await deps.send(
    forwardedMessage(await deps.read(mail.messageId), {
      support: deps.support,
      to: deps.to,
      verdicts: mail.verdicts,
    }),
  );
  return "sent";
}
