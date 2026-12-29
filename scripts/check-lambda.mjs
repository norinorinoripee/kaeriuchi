/**
 * AWS に置く前の確認：build/web.zip をひろげ、Lambda と同じ始め方で起動して、手元の DynamoDB につなぐ（CI で動かす）。
 *   docker run -p 8000:8000 amazon/dynamodb-local
 *   pnpm build && pnpm build:lambda && node scripts/check-lambda.mjs
 */
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { CreateTableCommand, DynamoDBClient } from "@aws-sdk/client-dynamodb";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const endpoint = process.env.TEST_DYNAMODB_ENDPOINT ?? "http://127.0.0.1:8000";
const HTTP = "127.0.0.1:3210";
const base = `http://${HTTP}`;

const tables = JSON.parse(
  readFileSync(join(ROOT, "server/dynamo/tables.json"), "utf8"),
);
const db = new DynamoDBClient({
  region: "ap-northeast-1",
  endpoint,
  credentials: { accessKeyId: "local", secretAccessKey: "local" },
});
const id = crypto.randomUUID();
for (const [kind, shape] of Object.entries(tables))
  await db.send(
    new CreateTableCommand({
      TableName: `${kind}-${id}`,
      BillingMode: "PAY_PER_REQUEST",
      ...shape,
    }),
  );
const settings = {
  AWS_REGION: "ap-northeast-1",
  DYNAMO_ENDPOINT: endpoint,
  DYNAMO_AUTH_TABLE: `auth-${id}`,
  DYNAMO_RECORDS_TABLE: `records-${id}`,
};

/** 問い合わせのメールと、AI の呼び出しの記録の設定を、AWS のかわりの小さなサーバーにつないで動かす */
async function checkOtherFunctions() {
  const seen = [];
  let logging = {};
  const xml = (body) => `<?xml version="1.0" encoding="UTF-8"?>${body}`;
  const fake = createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = Buffer.concat(chunks).toString();
    const { pathname, searchParams } = new URL(req.url, "http://fake");
    seen.push({ pathname, body });
    if (pathname === "/v2/email/outbound-emails") {
      res.setHeader("content-type", "application/json");
      return res.end('{"MessageId":"sent"}');
    }
    if (pathname === "/cloudformation") return res.end();
    if (pathname === "/logging/modelinvocations") {
      if (req.method === "PUT") logging = JSON.parse(body);
      res.setHeader("content-type", "application/json");
      return res.end(JSON.stringify(req.method === "GET" ? logging : {}));
    }
    if (pathname.endsWith("/inbox/m1"))
      return res.end("From: parent@example.com\r\nSubject: hi\r\n\r\nhelp");
    res.setHeader("content-type", "application/xml");
    if (searchParams.get("list-type") === "2")
      return res.end(
        xml(
          `<ListBucketResult><IsTruncated>false</IsTruncated><Contents><Key>inbox/m1</Key><LastModified>${new Date().toISOString()}</LastModified></Contents></ListBucketResult>`,
        ),
      );
    const action = new URLSearchParams(body).get("Action");
    return res.end(
      xml(
        `<${action}Response xmlns="http://ses.amazonaws.com/doc/2010-12-01/"><${action}Result/></${action}Response>`,
      ),
    );
  });
  await new Promise((ok) => fake.listen(0, "127.0.0.1", ok));
  const url = `http://127.0.0.1:${fake.address().port}`;
  Object.assign(process.env, {
    AWS_ENDPOINT_URL: url,
    AWS_ACCESS_KEY_ID: "local",
    AWS_SECRET_ACCESS_KEY: "local",
    INBOX_BUCKET: "bucket",
    INBOX_PREFIX: "inbox/",
    SUPPORT_EMAIL: "support@example.com",
    FORWARD_TO: "operator@example.com",
  });
  try {
    const support = createRequire(import.meta.url)(
      join(ROOT, "build/support/index.js"),
    );
    await support.forward({
      Records: [{ ses: { mail: { messageId: "m1" }, receipt: {} } }],
    });
    const sent = JSON.parse(
      seen.find((s) => s.pathname === "/v2/email/outbound-emails").body,
    );
    assert.deepEqual(sent.Destination.ToAddresses, ["operator@example.com"]);
    const raw = Buffer.from(sent.Content.Raw.Data, "base64").toString();
    assert.match(raw, /Reply-To: parent@example\.com\r\n/);
    assert.match(raw, /\r\n\r\nhelp$/);

    await support.activate({
      RequestType: "Create",
      ResponseURL: `${url}/cloudformation`,
      ResourceProperties: { RuleSetName: "mine" },
    });
    assert(seen.some((s) => /SetActive.*RuleSetName=mine/.test(s.body)));
    assert.equal(JSON.parse(seen.at(-1).body).Status, "SUCCESS");

    const aiLogging = createRequire(import.meta.url)(
      join(ROOT, "build/ai-logging/index.js"),
    );
    await aiLogging.handler({
      RequestType: "Create",
      ResponseURL: `${url}/cloudformation`,
      ResourceProperties: { LogGroupName: "ai", RoleArn: "role" },
    });
    assert.equal(JSON.parse(seen.at(-1).body).Status, "SUCCESS");
    assert.equal(logging.loggingConfig.textDataDeliveryEnabled, true);
    assert.equal(logging.loggingConfig.imageDataDeliveryEnabled, false);
  } finally {
    fake.closeAllConnections();
    fake.close();
  }
}

const dir = mkdtempSync(join(tmpdir(), "kaeriuchi-lambda-"));
execFileSync("unzip", ["-q", join(ROOT, "build/web.zip"), "-d", dir]);
const app = spawn(process.execPath, ["index.js"], {
  cwd: dir,
  stdio: "inherit",
  env: {
    PATH: process.env.PATH,
    NODE_ENV: "production",
    AWS_LAMBDA_HTTP_ENDPOINT: HTTP,
    APP_URL: base,
    SYNC_STORE: "dynamo",
    GIT_SHA: "check",
    ...settings,
  },
});
try {
  // Lambda は、10秒のうちに待ち受けを始めないと失敗にする
  const started = Date.now();
  let health;
  while (!health) {
    assert(Date.now() - started < 10_000, "10秒のうちに起動しませんでした");
    await sleep(100);
    health = await fetch(`${base}/api/health`).catch(() => undefined);
  }
  console.log(`起動：${Date.now() - started}ms`);
  assert.deepEqual(await health.json(), { status: "ok", version: "check" });

  // 画面と、画面の部品
  const page = await fetch(`${base}/login`);
  assert.equal(page.status, 200);
  const [script] = (await page.text()).match(/\/_next\/static\/[^"]+\.js/);
  assert.equal((await fetch(base + script)).status, 200);

  // ログインして、記録を送り、受け取る（どちらも DynamoDB に入る）
  const post = (path, body, cookie = "") =>
    fetch(base + path, {
      method: "POST",
      headers: { "content-type": "application/json", origin: base, cookie },
      body: JSON.stringify(body),
    });
  const link = await post("/api/auth/link", { email: "check@example.com" });
  const { devLink } = await link.json();
  const login = await post("/api/auth/verify", {
    token: devLink.split("#")[1],
  });
  assert.equal(login.status, 200);
  const cookie = login.headers.get("set-cookie").split(";")[0];
  const report = { id: "r1", reason: "unclear", createdDay: "2020-01-01" };
  const sync = await post(
    "/api/sync",
    {
      since: 0,
      changes: [{ entity: "report", id: "r1", op: "upsert", payload: report }],
    },
    cookie,
  );
  assert.equal((await sync.json()).cursor, 1);

  // 本文を読まずに断るときも、返事が返る（大きい写真のかわり）
  const refused = await fetch(`${base}/api/ai/analyze`, {
    method: "POST",
    body: new Uint8Array(3_000_000),
  });
  assert.equal(refused.status, 400);

  // 毎日の削除（1年より前の報告が消える）
  Object.assign(process.env, settings);
  const { handler } = createRequire(import.meta.url)(
    join(ROOT, "build/purge/index.js"),
  );
  assert.deepEqual(await handler(), { records: 1, guardians: 0 });

  await checkOtherFunctions();
  console.log("Lambda に置く形で動きました");
} finally {
  app.kill();
  rmSync(dir, { recursive: true, force: true });
  db.destroy();
}
