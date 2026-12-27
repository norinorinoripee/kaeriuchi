/**
 * ほかの家庭の記録に触れないことを、本物の AWS で確かめる（U8-SEC-4・Issue 41 の手順9）。
 * 手元で動かす DynamoDB は権限を調べないので、本物でしか確かめられない。
 *
 * 使い方：node scripts/check-family-isolation.mjs --profile personal
 *
 * 1. 動いているβ版の FamilyRole から権限の決まりを読み、同じ決まりの一時的なロールを作る
 *    （FamilyRole にはアプリしかなれないため。違うのは「だれがなれるか」だけ）
 * 2. うその家庭 A・B の記録を、本物の Records の表に1件ずつ置く
 * 3. A の権限で、A の記録には触れること、B の記録には触れないことを確かめる
 * 4. うその記録と一時的なロールを消す（途中で失敗しても消す）
 *
 * 本物の家庭の記録は、読まない・書かない・画面に出さない。動いているロールや表の設定も変えない。
 * 結果は公開の Issue に貼るので、アカウントの番号・ARN・表の名前は出さない。
 */
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { parseArgs } from "node:util";

const REGION = "ap-northeast-1";
const NAME = "KaeriuchiBeta";
const INDEX = "bySeq";
/** 作ったロールが AWS の全体に行きわたるのを待つ：5秒ごとに、2分まで */
const TRIES = 24;
const INTERVAL_MS = 5000;

const { values } = parseArgs({ options: { profile: { type: "string" } } });

class CheckError extends Error {}
/** AWS が返したエラー。code は「AccessDeniedException」など */
class AwsError extends Error {
  constructor(command, stderr) {
    const code = /\(([A-Za-z.]+)\) when calling/.exec(stderr)?.[1];
    super(`aws ${command}：${code ?? "動かせませんでした"}`);
    this.code = code;
    this.stderr = stderr;
  }
}

const sleep = (ms) =>
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

/** AWS CLI を動かす。session があれば、その家庭の権限で動かす */
function aws(args, session) {
  const env = { ...process.env, AWS_PAGER: "" };
  if (session) {
    delete env.AWS_PROFILE;
    delete env.AWS_DEFAULT_PROFILE;
    env.AWS_ACCESS_KEY_ID = session.AccessKeyId;
    env.AWS_SECRET_ACCESS_KEY = session.SecretAccessKey;
    env.AWS_SESSION_TOKEN = session.SessionToken;
  }
  const own = !session && values.profile ? ["--profile", values.profile] : [];
  try {
    const out = execFileSync(
      "aws",
      [...args, ...own, "--region", REGION, "--output", "json"],
      { env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
    );
    return out.trim() ? JSON.parse(out) : {};
  } catch (e) {
    if (e.code === "ENOENT")
      throw new CheckError("aws（AWS CLI）が見つかりません");
    throw new AwsError(args.slice(0, 2).join(" "), String(e.stderr ?? ""));
  }
}

const json = JSON.stringify;
const denied = (e) => e instanceof AwsError && /^AccessDenied/.test(e.code);

/** 動いているβ版の、ロールと表の名前 */
function findTargets() {
  const resources = (stack) =>
    aws([
      "cloudformation",
      "describe-stack-resources",
      "--stack-name",
      `${NAME}-${stack}`,
    ]).StackResources;
  const only = (list, type, word) => {
    const found = list.filter(
      (r) => r.ResourceType === type && r.LogicalResourceId.startsWith(word),
    );
    if (found.length !== 1)
      throw new CheckError(`${word} が1つに決まりません（${found.length}個）`);
    return found[0].PhysicalResourceId;
  };
  const app = resources("App");
  return {
    familyRole: only(app, "AWS::IAM::Role", "FamilyRole"),
    webRole: only(app, "AWS::IAM::Role", "WebRole"),
    table: only(resources("Data"), "AWS::DynamoDB::Table", "Records"),
  };
}

/** FamilyRole の決まり（だれがなれるか・何ができるか） */
function readRole(name) {
  const role = aws(["iam", "get-role", "--role-name", name]).Role;
  const attached = aws([
    "iam",
    "list-attached-role-policies",
    "--role-name",
    name,
  ]).AttachedPolicies;
  if (attached.length > 0 || role.PermissionsBoundary)
    throw new CheckError(
      "FamilyRole に、設計にない決まりが付いています。止めます",
    );
  const policies = aws([
    "iam",
    "list-role-policies",
    "--role-name",
    name,
  ]).PolicyNames.map(
    (p) =>
      aws(["iam", "get-role-policy", "--role-name", name, "--policy-name", p])
        .PolicyDocument,
  );
  if (policies.length === 0)
    throw new CheckError("FamilyRole の決まりが読めません");
  return { arn: role.Arn, trust: role.AssumeRolePolicyDocument, policies };
}

const results = [];
function record(name, ok, detail = "") {
  results.push(ok);
  console.log(`${ok ? "✅" : "❌"} ${name}${detail ? `：${detail}` : ""}`);
}
function expectAllowed(name, fn) {
  try {
    fn();
    record(name, true);
  } catch (e) {
    if (!(e instanceof AwsError)) throw e;
    record(name, false, `できませんでした（${e.code}）`);
  }
}
/** 断られたら合格。ほかのエラーは「確かめられていない」ので不合格にする */
function expectDenied(name, fn) {
  try {
    fn();
    record(name, false, "断られませんでした");
  } catch (e) {
    if (!(e instanceof AwsError)) throw e;
    if (denied(e)) record(name, true);
    else record(name, false, `別のエラーです（${e.code}）`);
  }
}

function check({ familyRole, webRole, table }) {
  const run = randomUUID().slice(0, 8);
  const A = `check-a-${randomUUID()}`;
  const B = `check-b-${randomUUID()}`;
  const tempRole = `KaeriuchiCheck-${run}`;
  const key = (pk, sk = "R#check#1") => ({ pk: { S: pk }, sk: { S: sk } });
  const item = (pk, sk) => ({
    ...key(pk, sk),
    seq: { N: "1" },
    payload: { S: "check" },
  });
  const get = (pk) => [
    "dynamodb",
    "get-item",
    "--table-name",
    table,
    "--key",
    json(key(pk)),
    "--consistent-read",
  ];
  const put = (pk, sk) => [
    "dynamodb",
    "put-item",
    "--table-name",
    table,
    "--item",
    json(item(pk, sk)),
  ];
  const remove = (pk, sk) => [
    "dynamodb",
    "delete-item",
    "--table-name",
    table,
    "--key",
    json(key(pk, sk)),
  ];
  const query = (pk, ...more) => [
    "dynamodb",
    "query",
    "--table-name",
    table,
    ...more,
    "--key-condition-expression",
    "pk = :pk",
    "--expression-attribute-values",
    json({ ":pk": { S: pk } }),
  ];
  const update = (pk) => [
    "dynamodb",
    "update-item",
    "--table-name",
    table,
    "--key",
    json(key(pk)),
    "--update-expression",
    "SET payload = :v",
    "--expression-attribute-values",
    json({ ":v": { S: "changed" } }),
  ];
  const batchWrite = (...requests) => [
    "dynamodb",
    "batch-write-item",
    "--request-items",
    json({ [table]: requests }),
  ];
  const transactPut = (...items) => [
    "dynamodb",
    "transact-write-items",
    "--transact-items",
    json(items.map((Item) => ({ Put: { TableName: table, Item } }))),
  ];
  const scan = (...more) => [
    "dynamodb",
    "scan",
    "--table-name",
    table,
    "--limit",
    "1",
    "--no-paginate",
    "--select",
    "COUNT",
    ...more,
  ];
  const assume = (arn, ...tags) => [
    "sts",
    "assume-role",
    "--role-arn",
    arn,
    "--role-session-name",
    "check",
    "--duration-seconds",
    "900",
    ...(tags.length
      ? ["--tags", json(tags.map(([Key, Value]) => ({ Key, Value })))]
      : []),
  ];

  const me = aws(["sts", "get-caller-identity"]);
  if (me.Arn.endsWith(":root"))
    throw new CheckError(
      "ルートユーザーでは確かめられません。管理者の IAM ユーザーか SSO で動かしてください",
    );
  const real = readRole(familyRole);

  let roleMade = false;
  const policyNames = [];
  try {
    console.log("一時的なロールと、うその家庭 A・B を用意しています…");
    // 「だれがなれるか」だけを、このアカウントの管理者に替える。印の条件はそのまま
    const partition = me.Arn.split(":")[1];
    const trust = {
      ...real.trust,
      Statement: real.trust.Statement.map((s) => ({
        ...s,
        Principal: { AWS: `arn:${partition}:iam::${me.Account}:root` },
      })),
    };
    const { Arn: tempArn } = aws([
      "iam",
      "create-role",
      "--role-name",
      tempRole,
      "--assume-role-policy-document",
      json(trust),
      "--description",
      "kaeriuchi: temporary isolation check (safe to delete)",
    ]).Role;
    roleMade = true;
    for (const [i, doc] of real.policies.entries()) {
      policyNames.push(`p${i}`);
      aws([
        "iam",
        "put-role-policy",
        "--role-name",
        tempRole,
        "--policy-name",
        `p${i}`,
        "--policy-document",
        json(doc),
      ]);
    }
    for (const pk of [A, B]) aws(put(pk));

    // 作った直後は、まだなれない・触れないことがある。A が自分の記録を読めるまで待つ
    let a;
    for (let i = 1; !a; i++) {
      try {
        const s = aws(assume(tempArn, ["guardian", A])).Credentials;
        aws(get(A), s);
        a = s;
      } catch (e) {
        if (!denied(e) || i >= TRIES) throw e;
        sleep(INTERVAL_MS);
      }
    }

    console.log("\n家庭 A の権限で、A の記録に触れる（できるのが正しい）");
    expectAllowed("A を一覧で読む", () => aws(query(A), a));
    expectAllowed("A を番号の順に読む", () =>
      aws(query(A, "--index-name", INDEX), a),
    );
    expectAllowed("A を書きかえる", () => aws(update(A), a));
    expectAllowed("A にまとめて書く", () =>
      aws(transactPut(item(A, "R#check#2")), a),
    );
    expectAllowed("A をまとめて消す", () =>
      aws(batchWrite({ DeleteRequest: { Key: key(A, "R#check#2") } }), a),
    );

    console.log("\n家庭 A の権限で、B の記録に触れる（断られるのが正しい）");
    expectDenied("B を1件読む", () => aws(get(B), a));
    expectDenied("B を一覧で読む", () => aws(query(B), a));
    expectDenied("B を番号の順に読む", () =>
      aws(query(B, "--index-name", INDEX), a),
    );
    expectDenied("A と B をまとめて読む", () =>
      aws(
        [
          "dynamodb",
          "batch-get-item",
          "--request-items",
          json({ [table]: { Keys: [key(A), key(B)] } }),
        ],
        a,
      ),
    );
    expectDenied("B をまとめて読む（トランザクション）", () =>
      aws(
        [
          "dynamodb",
          "transact-get-items",
          "--transact-items",
          json([{ Get: { TableName: table, Key: key(B) } }]),
        ],
        a,
      ),
    );
    expectDenied("B を SQL の形で読む", () =>
      aws(
        [
          "dynamodb",
          "execute-statement",
          "--statement",
          `SELECT pk FROM "${table}" WHERE pk = '${B}'`,
        ],
        a,
      ),
    );
    expectDenied("B に新しく書く", () => aws(put(B, "R#check#2"), a));
    expectDenied("B を書きかえる", () => aws(update(B), a));
    expectDenied("B を消す", () => aws(remove(B), a));
    expectDenied("A と B にまとめて書く", () =>
      aws(
        batchWrite(
          { PutRequest: { Item: item(A, "R#check#3") } },
          { PutRequest: { Item: item(B, "R#check#3") } },
        ),
        a,
      ),
    );
    expectDenied("A と B にまとめて書く（トランザクション）", () =>
      aws(transactPut(item(A, "R#check#3"), item(B, "R#check#3")), a),
    );

    console.log("\n全部の家庭をまとめて読む（断られるのが正しい）");
    // 断られなかったときも、件数だけを1件分読み、中身は出さない
    expectDenied("表の全体を読む", () => aws(scan(), a));
    expectDenied("番号の一覧の全体を読む", () =>
      aws(scan("--index-name", INDEX), a),
    );

    console.log("\n印をごまかして入る（断られるのが正しい）");
    expectDenied("印を付けずに入る", () => aws(assume(tempArn)));
    expectDenied("余計な印を付けて入る", () =>
      aws(assume(tempArn, ["guardian", A], ["other", "x"])),
    );
    expectDenied("管理者が、本物のロールに直接入る", () =>
      aws(assume(real.arn, ["guardian", A])),
    );

    console.log("\nアプリそのものの権限");
    const tableArn = aws(["dynamodb", "describe-table", "--table-name", table])
      .Table.TableArn;
    const webArn = aws(["iam", "get-role", "--role-name", webRole]).Role.Arn;
    const open = aws([
      "iam",
      "simulate-principal-policy",
      "--policy-source-arn",
      webArn,
      "--action-names",
      "dynamodb:GetItem",
      "dynamodb:Query",
      "dynamodb:Scan",
      "dynamodb:PutItem",
      "dynamodb:UpdateItem",
      "dynamodb:DeleteItem",
      "--resource-arns",
      tableArn,
      `${tableArn}/index/${INDEX}`,
    ]).EvaluationResults.filter((r) => r.EvalDecision === "allowed");
    record(
      "家庭の印なしでは、記録の表に触れない（AWS の権限の計算）",
      open.length === 0,
    );

    const b = aws(query(B)).Items;
    record(
      "B の記録は、もとのまま残っている",
      b.length === 1 && json(b[0].payload) === json({ S: "check" }),
    );
  } finally {
    console.log("\n片付けています…");
    const left = [];
    const clean = (what, fn) => {
      try {
        fn();
      } catch (e) {
        left.push(`${what}（${e.message}）`);
      }
    };
    for (const pk of [A, B])
      clean(`うその家庭の記録 ${pk}`, () => {
        for (const { sk } of aws(query(pk, "--consistent-read")).Items)
          aws(remove(pk, sk.S));
      });
    if (roleMade) {
      for (const p of policyNames)
        clean(`一時的なロールの決まり ${p}`, () =>
          aws([
            "iam",
            "delete-role-policy",
            "--role-name",
            tempRole,
            "--policy-name",
            p,
          ]),
        );
      clean(`一時的なロール ${tempRole}`, () =>
        aws(["iam", "delete-role", "--role-name", tempRole]),
      );
    }
    record(
      "うその記録と一時的なロールを消した",
      left.length === 0,
      left.join("、"),
    );
  }
}

// Ctrl+C で止めても、片付けてから終わる（動いている aws が止まり、finally に進む）
process.on("SIGINT", () => {});

try {
  check(findTargets());
  const bad = results.filter((ok) => !ok).length;
  console.log(
    bad === 0
      ? `\n合格：${results.length}個すべて正しい結果でした`
      : `\n不合格：${results.length}個のうち ${bad}個が正しくありません。ほかの家庭は招待しないでください`,
  );
  process.exitCode = bad === 0 ? 0 : 1;
} catch (e) {
  if (!(e instanceof CheckError || e instanceof AwsError)) throw e;
  console.error(`\n最後まで確かめられませんでした：${e.message}`);
  process.exitCode = 1;
}
