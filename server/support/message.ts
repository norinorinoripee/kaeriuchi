/**
 * 問い合わせのメールを、運営者に転送する形に書き直す。
 * - 送り主（From）は support@ に替える。もとの送り主のままだと、なりすましと見なされて届かない
 * - 返信先（Reply-To）に、もとの送り主を入れる
 * - 残すのは、決めたヘッダーだけ。X-SES-… など、送るときの動きを変えるヘッダーを持ちこませない
 * 本文は1バイトも変えない（文字コードを読まずに、latin1 で1バイト＝1文字として扱う）
 */
const KEEP =
  /^(date|mime-version|content-[a-z-]+|in-reply-to|references|message-id)$/;

export interface Verdicts {
  spam?: string;
  dmarc?: string;
}

const encoded = (s: string) =>
  `=?UTF-8?B?${Buffer.from(s, "utf8").toString("base64")}?=`;

/** 件名の頭に付ける注意。判定が付かなかったときは、付けない */
export function warnings({ spam, dmarc }: Verdicts): string {
  return [
    spam === "FAIL" ? "【迷惑メールかも】" : "",
    dmarc === "FAIL" ? "【送り主がにせものかも】" : "",
  ].join("");
}

function split(raw: string): { headers: string[]; body: string } {
  const end = /\r?\n\r?\n/.exec(raw);
  const head = end ? raw.slice(0, end.index) : raw;
  return {
    // 次の行に続くヘッダー（頭が空白）は、1つにまとめる
    headers: head.split(/\r?\n(?![ \t])/),
    body: end ? raw.slice(end.index + end[0].length) : "",
  };
}

export function forwardedMessage(
  original: Uint8Array,
  options: { support: string; to: string; verdicts: Verdicts },
): Uint8Array {
  const { headers, body } = split(Buffer.from(original).toString("latin1"));
  const kept: string[] = [];
  const first = new Map<string, string>();
  for (const line of headers) {
    const colon = line.indexOf(":");
    if (colon < 1) continue;
    const name = line.slice(0, colon).trim().toLowerCase();
    // 同じヘッダーが2つあると SES が断るので、初めの1つだけを使う
    if (first.has(name)) continue;
    first.set(name, line.slice(colon + 1).trim());
    if (KEEP.test(name)) kept.push(line.replace(/\r?\n/g, "\r\n"));
  }
  const oneLine = (name: string) =>
    first.get(name)?.replace(/\r?\n[ \t]*/g, " ");
  const replyTo = oneLine("reply-to") || oneLine("from");
  const warning = warnings(options.verdicts);
  const subject = [
    warning && encoded(warning),
    first.get("subject")?.replace(/\r?\n/g, "\r\n") || encoded("（件名なし）"),
  ]
    .filter(Boolean)
    .join("\r\n ");
  const lines = [
    `From: ${encoded("かえりうち問い合わせ")} <${options.support}>`,
    // 送れる相手を運営者だけにした権限（infra/cdk/lib/mail.ts）に、ヘッダーの宛先も合わせる
    `To: <${options.to}>`,
    ...(replyTo ? [`Reply-To: ${replyTo}`] : []),
    `Subject: ${subject}`,
    ...kept,
  ];
  return Buffer.from(`${lines.join("\r\n")}\r\n\r\n${body}`, "latin1");
}
