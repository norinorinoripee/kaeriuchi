import {
  GetObjectCommand,
  ListObjectsV2Command,
  S3Client,
} from "@aws-sdk/client-s3";
import {
  DescribeActiveReceiptRuleSetCommand,
  SESClient,
  SetActiveReceiptRuleSetCommand,
} from "@aws-sdk/client-ses";
import { SESv2Client, SendEmailCommand } from "@aws-sdk/client-sesv2";
import { setReceiving } from "@/server/support/activate";
import { forward as forwardMail } from "@/server/support/forward";

/**
 * 問い合わせのメール（infra/cdk/lib/mail.ts）。
 * - forward：support@ に届いたメールを、運営者のアドレスに転送する
 * - activate：デプロイのときに、受け取りを始める（消すときは止める）
 * 記録には、送り主・件名・本文を出さない
 */
const need = (key: string) => {
  const v = process.env[key];
  if (!v) throw new Error(`${key} がありません`);
  return v;
};

interface Verdict {
  status: string;
}
export interface ReceiptEvent {
  Records: {
    ses: {
      mail: { messageId: string };
      receipt: {
        spamVerdict?: Verdict;
        virusVerdict?: Verdict;
        dmarcVerdict?: Verdict;
      };
    };
  }[];
}

export async function forward(event: ReceiptEvent) {
  const s3 = new S3Client({});
  const ses = new SESv2Client({});
  const Bucket = need("INBOX_BUCKET");
  const Prefix = need("INBOX_PREFIX");
  for (const { ses: record } of event.Records) {
    const { mail, receipt } = record;
    const result = await forwardMail(
      {
        messageId: mail.messageId,
        verdicts: {
          spam: receipt.spamVerdict?.status,
          virus: receipt.virusVerdict?.status,
          dmarc: receipt.dmarcVerdict?.status,
        },
      },
      {
        support: need("SUPPORT_EMAIL"),
        to: need("FORWARD_TO"),
        async receivedTimes() {
          const page = await s3.send(
            new ListObjectsV2Command({ Bucket, Prefix }),
          );
          if (page.IsTruncated) return null;
          return (page.Contents ?? []).map(
            (o) => o.LastModified?.getTime() ?? 0,
          );
        },
        async read(id) {
          const object = await s3.send(
            new GetObjectCommand({ Bucket, Key: `${Prefix}${id}` }),
          );
          if (!object.Body) throw new Error("メールの中身がありません");
          return object.Body.transformToByteArray();
        },
        async send(Data) {
          await ses.send(
            new SendEmailCommand({
              FromEmailAddress: need("SUPPORT_EMAIL"),
              Destination: { ToAddresses: [need("FORWARD_TO")] },
              Content: { Raw: { Data } },
            }),
          );
        },
      },
    );
    console.log(
      JSON.stringify({ level: "info", event: "support_mail", result }),
    );
  }
}

export interface CloudFormationEvent {
  RequestType: "Create" | "Update" | "Delete";
  ResponseURL: string;
  StackId: string;
  RequestId: string;
  LogicalResourceId: string;
  ResourceProperties: { RuleSetName: string };
}

export async function activate(event: CloudFormationEvent) {
  const ses = new SESClient({});
  const name = event.ResourceProperties.RuleSetName;
  let failed: string | undefined;
  try {
    await setReceiving(event.RequestType, name, {
      active: async () =>
        (await ses.send(new DescribeActiveReceiptRuleSetCommand({}))).Metadata
          ?.Name,
      use: async (RuleSetName) => {
        await ses.send(new SetActiveReceiptRuleSetCommand({ RuleSetName }));
      },
    });
  } catch (e) {
    failed = e instanceof Error ? e.message : "受け取りを始められませんでした";
  }
  // CloudFormation は、この返事が来るまで待つ
  const res = await fetch(event.ResponseURL, {
    method: "PUT",
    body: JSON.stringify({
      Status: failed ? "FAILED" : "SUCCESS",
      Reason: failed,
      PhysicalResourceId: "receiving",
      StackId: event.StackId,
      RequestId: event.RequestId,
      LogicalResourceId: event.LogicalResourceId,
    }),
  });
  if (!res.ok) throw new Error(`返事を送れませんでした（${res.status}）`);
}
