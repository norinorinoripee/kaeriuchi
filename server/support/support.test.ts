import { describe, expect, it, vi } from "vitest";
import { type RuleSets, setReceiving } from "./activate";
import { DAILY_LIMIT, type ForwardDeps, forward } from "./forward";
import { forwardedMessage } from "./message";

const support = "support@kaeriuchi.example.jp";
const to = "operator@example.com";
const text = (
  raw: string | Uint8Array,
  verdicts: { spam?: string; dmarc?: string } = {},
) =>
  Buffer.from(
    forwardedMessage(typeof raw === "string" ? Buffer.from(raw) : raw, {
      support,
      to,
      verdicts,
    }),
  ).toString("latin1");
const decode = (s: string) =>
  s.replace(/=\?UTF-8\?B\?([^?]*)\?=/g, (_, b) =>
    Buffer.from(b, "base64").toString("utf8"),
  );

describe("転送する形に書き直す", () => {
  const raw = [
    "Return-Path: <parent@example.com>",
    "DKIM-Signature: v=1; a=rsa-sha256;",
    " b=abc",
    "X-SES-CONFIGURATION-SET: evil",
    "Bcc: someone@example.com",
    'From: "Parent"',
    " <parent@example.com>",
    "To: support@kaeriuchi.example.jp",
    "Subject: =?UTF-8?B?44GT44KT44Gr44Gh44Gv?=",
    "Content-Type: multipart/mixed;",
    '\tboundary="b"',
    "",
    "--b",
    "From: not a header",
    "",
    "body",
  ].join("\r\n");

  it("送り主は support@、返信先はもとの送り主。危ないヘッダーは消し、本文は変えない", () => {
    const out = text(raw);
    const [head, ...rest] = out.split("\r\n\r\n");
    expect(decode(head)).toContain(
      `From: かえりうち問い合わせ <${support}>\r\n`,
    );
    expect(head).toContain(`\r\nTo: <${to}>\r\n`);
    expect(head).toContain('Reply-To: "Parent" <parent@example.com>\r\n');
    expect(decode(head)).toContain("Subject: こんにちは\r\n");
    expect(head).toContain('Content-Type: multipart/mixed;\r\n\tboundary="b"');
    expect(head).not.toMatch(/DKIM|b=abc|X-SES|Bcc|Return-Path/i);
    expect(head.match(/^(From|To|Subject):/gm)).toHaveLength(3);
    expect(rest.join("\r\n\r\n")).toBe("--b\r\nFrom: not a header\r\n\r\nbody");
  });

  it("もとの返信先があれば使う。改行が LF だけでも、件名も送り主もなくても、こわれない", () => {
    expect(text("From: a@example.com\nReply-To: b@example.com\n\nhi")).toMatch(
      /\r\nReply-To: b@example\.com\r\n[\s\S]*\r\n\r\nhi$/,
    );
    const empty = text("こわれたメール");
    expect(empty).not.toContain("Reply-To");
    expect(decode(empty)).toContain("Subject: （件名なし）");
  });

  it("同じヘッダーが2つあっても、1つにする", () => {
    const out = text("From: a@example.com\nDate: x\nDate: y\n\n");
    expect(out.match(/^Date:/gm)).toHaveLength(1);
  });

  it("文字コードが UTF-8 でない本文も、1バイトも変えない", () => {
    const body = Uint8Array.from({ length: 256 }, (_, i) => i);
    const out = Buffer.from(
      text(Buffer.concat([Buffer.from("From: a@example.com\r\n\r\n"), body])),
      "latin1",
    );
    expect(out.subarray(-256).equals(Buffer.from(body))).toBe(true);
  });

  it("迷惑メール・にせものの疑いは、件名で知らせる", () => {
    expect(
      decode(text("Subject: hi\n\n", { spam: "FAIL", dmarc: "FAIL" })),
    ).toContain(
      "Subject: 【迷惑メールかも】【送り主がにせものかも】\r\n hi\r\n",
    );
    expect(text("Subject: hi\n\n", { spam: "PASS", dmarc: "GRAY" })).toContain(
      "Subject: hi\r\n",
    );
  });
});

describe("転送", () => {
  const now = Date.UTC(2026, 11, 28);
  const deps = (times: number[] | null) => ({
    support,
    to,
    now: () => now,
    receivedTimes: vi.fn(async () => times),
    read: vi.fn(async () => Buffer.from("From: a@example.com\r\n\r\nhi")),
    send: vi.fn<ForwardDeps["send"]>(async () => {}),
  });
  const mail = { messageId: "m1", verdicts: { virus: "PASS" } };

  it("届いたメールを読んで送る", async () => {
    const d = deps([now]);
    expect(await forward(mail, d)).toBe("sent");
    expect(d.read).toHaveBeenCalledWith("m1");
    expect(d.send).toHaveBeenCalledOnce();
  });

  it("ウイルスが見つかったら送らない", async () => {
    const d = deps([now]);
    expect(
      await forward({ messageId: "m1", verdicts: { virus: "FAIL" } }, d),
    ).toBe("virus");
    expect(d.send).not.toHaveBeenCalled();
  });

  it("24時間に上限より多く届いたら止める（前の日の分は数えない）", async () => {
    const full = Array.from({ length: DAILY_LIMIT }, () => now - 1000);
    const yesterday = now - 25 * 60 * 60 * 1000;
    await expect(forward(mail, deps([...full, yesterday]))).resolves.toBe(
      "sent",
    );
    for (const times of [[...full, now], null]) {
      const d = deps(times);
      await expect(forward(mail, d)).rejects.toThrow(/多すぎる/);
      expect(d.send).not.toHaveBeenCalled();
    }
    // 時計を渡さなければ、いまの時刻で数える
    const { now: _, ...real } = deps(full);
    await expect(forward(mail, real)).resolves.toBe("sent");
  });
});

describe("受け取りを始める・止める", () => {
  const sets = (active?: string) => ({
    active: vi.fn(async () => active),
    use: vi.fn<RuleSets["use"]>(async () => {}),
  });

  it("何も使われていなければ始める。もう使っていれば何もしない", async () => {
    const none = sets();
    await setReceiving("Create", "mine", none);
    expect(none.use).toHaveBeenCalledWith("mine");
    const mine = sets("mine");
    await setReceiving("Update", "mine", mine);
    expect(mine.use).not.toHaveBeenCalled();
  });

  it("ほかの用途のものが使われていたら、替えない・止めない", async () => {
    const other = sets("other");
    await expect(setReceiving("Create", "mine", other)).rejects.toThrow(/別の/);
    await setReceiving("Delete", "mine", other);
    expect(other.use).not.toHaveBeenCalled();
  });

  it("消すときは、自分のものだけを止める", async () => {
    const mine = sets("mine");
    await setReceiving("Delete", "mine", mine);
    expect(mine.use).toHaveBeenCalledWith(undefined);
  });
});
