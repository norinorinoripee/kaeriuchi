/**
 * β版のデプロイ（infrastructure-design.md §2・docs/deploy.md）。
 * GitHub Actions の「Deploy」（.github/workflows/deploy.yml）から動かす。AWS には OIDC でログイン済み。
 * 初めの1回は、サブドメインのホストゾーンだけを作り、DNS に足す NS レコードを出して止まる。
 * NS が反映されたあとは、作っておいたアプリ（scripts/build-lambda.mjs の build/）を送り、構成とアプリを新しくする。
 * destroy を付けると、お金がかかるものをデータごと全部消す（.github/workflows/destroy.yml）。
 * リポジトリは公開で、実行の記録も誰でも読める。アカウントの番号・ドメインなどは、出す前に伏せる。
 */
import { spawn } from "node:child_process";
import { resolveNs } from "node:dns/promises";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("../", import.meta.url));
const CDK_DIR = join(ROOT, "infra", "cdk");
const NAME = "KaeriuchiBeta";
const REGION = "ap-northeast-1";
/** 新しい版の確認：10秒ごとに、5分まで */
const CHECKS = 30;
const CHECK_INTERVAL_MS = 10_000;

const { env } = process;
/** GitHub の環境「beta」の秘密の設定。画面には出さない */
const PRIVATE = [
  "KAERIUCHI_AWS_ACCOUNT",
  "KAERIUCHI_DOMAIN",
  "KAERIUCHI_ALERT_EMAIL",
  "KAERIUCHI_OPERATOR_NAME",
];

/** 出す前に伏せる（GitHub も秘密の値を伏せるが、小文字にした形や、親のドメインは伏せないため） */
const hidden = PRIVATE.flatMap((key) => {
  const value = env[key]?.trim();
  if (!value) return [];
  if (key !== "KAERIUCHI_DOMAIN") return [value];
  const parent = value.split(".").slice(1).join(".");
  return parent.includes(".") ? [value, parent] : [value];
}).sort((a, b) => b.length - a.length);
const pattern = new RegExp(
  [
    "arn:aws[^\\s\"',)]*",
    ...hidden.map((s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")),
  ].join("|"),
  "gi",
);
const redact = (s) => s.replace(pattern, "***");
const say = (s) => console.log(redact(s));

class DeployError extends Error {}
const fail = (message) => {
  throw new DeployError(message);
};

/** コマンドを動かす。capture なら標準出力を返し、そうでなければ伏せながら画面に出す */
function run(
  command,
  args,
  { cwd = ROOT, capture = false, quiet = false } = {},
) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let out = "";
    if (capture) {
      child.stdout.setEncoding("utf8");
      child.stdout.on("data", (d) => {
        out += d;
      });
    } else createInterface({ input: child.stdout }).on("line", say);
    let err = "";
    createInterface({ input: child.stderr }).on("line", (line) => {
      err += `${line}\n`;
      if (!quiet) say(line);
    });
    child.on("error", reject);
    child.on("close", (code) =>
      code === 0
        ? resolve(out.trim())
        : reject(
            new DeployError(`${command} が失敗したので、ここで止めます`, {
              cause: err,
            }),
          ),
    );
  });
}
const aws = (...args) =>
  run("aws", [...args, "--output", "text"], { capture: true });
const cdk = (command, stacks, ...options) =>
  run(
    join(CDK_DIR, "node_modules", ".bin", "cdk"),
    [command, ...stacks.map((s) => `${NAME}-${s}`), ...options],
    { cwd: CDK_DIR },
  );
// 続けるかは、PR のマージで決めてある（ここでは聞けない）
const DEPLOY_OPTIONS = ["--require-approval", "never", "--progress", "events"];
const cdkDeploy = (...stacks) => cdk("deploy", stacks, ...DEPLOY_OPTIONS);
/** スタックの状態。なければ null（調べられなかったときは、ないことにせず止める） */
async function stackStatus(stack) {
  try {
    return await run(
      "aws",
      [
        "cloudformation",
        "describe-stacks",
        "--stack-name",
        `${NAME}-${stack}`,
        "--query",
        "Stacks[0].StackStatus",
        "--output",
        "text",
      ],
      { capture: true, quiet: true },
    );
  } catch (e) {
    if (/does not exist/.test(e.cause ?? "")) return null;
    say(String(e.cause ?? ""));
    throw e;
  }
}
const output = async (stack, key) =>
  (await aws(
    "cloudformation",
    "describe-stacks",
    "--stack-name",
    `${NAME}-${stack}`,
    "--query",
    `Stacks[0].Outputs[?OutputKey=='${key}'].OutputValue`,
  )) || fail(`${NAME}-${stack} の ${key} が読めません`);

const nameServers = async () =>
  (await output("Zone", "NameServers"))
    .split(/[\s,]+/)
    .map((s) => s.replace(/\.$/, "").toLowerCase())
    .sort();

/** 残すのは、お金がほとんどかからず、作り直すと手間がかかるもの（Zone：NS の登録・Cert：証明書・Mail：送信元の確認）だけ */
async function destroyAll() {
  const existing = async (...stacks) => {
    const found = [];
    for (const s of stacks) if (await stackStatus(s)) found.push(s);
    return found;
  };
  const destroy = async (...stacks) => {
    const found = await existing(...stacks);
    if (found.length > 0)
      await cdk("destroy", found, "--exclusively", "--force");
  };

  // 1. アプリを止める（使っている人がいないようにしてから、データを消す）
  await destroy("Ops", "App");
  // 2. 「消せない設定」を外す。消しかけ・作りかけのスタックは更新できないので、そのまま消す
  env.KAERIUCHI_ALLOW_DESTROY = "true";
  const locked = [];
  for (const s of ["Code", "Data"])
    if (/^(CREATE|UPDATE|UPDATE_ROLLBACK)_COMPLETE$/.test(await stackStatus(s)))
      locked.push(s);
  if (locked.length > 0)
    await cdk("deploy", locked, "--exclusively", ...DEPLOY_OPTIONS);
  // 3. 消す。Code を先に消すと、途中で止まっても、マージで作り直されない（deployApp の前の確認）
  await destroy("Code");
  await destroy("Data");

  const left = await existing("Ops", "App", "Code", "Data");
  if (left.length > 0) fail(`まだ残っています：${left.join("、")}`);
  say(
    "\n消しました。残っているのは、サブドメインの置き場所（月 約80円）と、証明書・メールの送信元の設定（無料）だけです。\nもう一度使うときは、「Deploy」を手で動かしてください（それまでは、マージしても作られません）",
  );
}

async function deployApp(domain) {
  const tag = await run("git", ["rev-parse", "--short=12", "HEAD"], {
    capture: true,
  });
  const zip = join(ROOT, "build", "web.zip");
  const purgeDir = join(ROOT, "build", "purge");
  const supportDir = join(ROOT, "build", "support");
  const aiLoggingDir = join(ROOT, "build", "ai-logging");
  if (
    !existsSync(zip) ||
    ![purgeDir, supportDir, aiLoggingDir].every((d) =>
      existsSync(join(d, "index.js")),
    )
  )
    fail("先に pnpm build と pnpm build:lambda を実行してください");

  // NS が反映されていないと、証明書の確認が終わらず、デプロイが止まったままになる
  await cdkDeploy("Zone");
  const wanted = await nameServers();
  const found = (await resolveNs(domain).catch(() => [])).map((s) =>
    s.toLowerCase(),
  );
  if (!wanted.every((ns) => found.includes(ns)))
    fail(
      `次の4行を、いまの DNS に、かえりうち用のサブドメインの NS レコードとして足してください。\n足してあるなら、反映されるまで待ってから、もう一度動かしてください：\n${wanted.join("\n")}`,
    );

  // 1. プログラムの置き場所
  await cdkDeploy("Zone", "Cert", "Code");
  // 2. アプリを送る（同じコミットのものがあれば、送らずに使う）
  const bucket = await output("Code", "BucketName");
  const key = `${tag}.zip`;
  Object.assign(env, {
    KAERIUCHI_VERSION: tag,
    KAERIUCHI_CODE_KEY: key,
    KAERIUCHI_CODE_VERSION_ID: await sendPackage(bucket, key, zip),
    KAERIUCHI_PURGE_DIR: purgeDir,
    KAERIUCHI_SUPPORT_DIR: supportDir,
    KAERIUCHI_AI_LOGGING_DIR: aiLoggingDir,
  });
  // 3. 構成とアプリ
  await cdkDeploy("Zone", "Cert", "Code", "Mail", "Data", "App", "Ops");
  // 4. 新しい版が動いているかを確かめる（初めての日は、DNS に出るまで少しかかる）
  await checkVersion(domain, tag);
  await removeOldPackages(bucket, key);
  say(`\nデプロイしました（${tag}）`);
}

/** S3 にあるプログラムの一覧（新しい順） */
async function packages(bucket) {
  const found = JSON.parse(
    (await run(
      "aws",
      ["s3api", "list-objects-v2", "--bucket", bucket, "--output", "json"],
      { capture: true },
    )) || "{}",
  );
  return (found.Contents ?? [])
    .sort((a, b) => b.LastModified.localeCompare(a.LastModified))
    .map((o) => o.Key);
}

/** 送って、版の番号を返す */
async function sendPackage(bucket, key, zip) {
  const at = ["--bucket", bucket, "--key", key, "--query", "VersionId"];
  if ((await packages(bucket)).includes(key)) {
    say(`${key} は送ってあります`);
    return aws("s3api", "head-object", ...at);
  }
  return aws("s3api", "put-object", ...at, "--body", zip);
}

/** 動いている版と、新しいほうから5つを残して消す（Lambda は動いている間も、ここから読む） */
async function removeOldPackages(bucket, current) {
  for (const key of (await packages(bucket)).slice(5))
    if (key !== current)
      await aws("s3api", "delete-object", "--bucket", bucket, "--key", key);
}

async function checkVersion(domain, tag) {
  let last = "";
  for (let i = 0; i < CHECKS; i++) {
    if (i > 0) await sleep(CHECK_INTERVAL_MS);
    try {
      const res = await fetch(`https://${domain}/api/health`);
      if (!res.ok) last = `アプリが応答しません（${res.status}）`;
      else {
        const { version } = await res.json();
        if (version === tag) return;
        last = `動いている版（${version}）が、デプロイした版（${tag}）と違います`;
      }
    } catch (e) {
      last = `アプリにつながりません（${e?.cause?.code ?? e?.name}）`;
    }
  }
  fail(last);
}

try {
  const missing = PRIVATE.filter((key) => !env[key]?.trim());
  if (missing.length > 0)
    fail(
      `GitHub の環境「beta」の秘密の設定が足りません：${missing.join("、")}`,
    );
  process.loadEnvFile(join(CDK_DIR, "beta.env"));
  Object.assign(env, {
    AWS_REGION: REGION,
    AWS_DEFAULT_REGION: REGION,
    AWS_PAGER: "",
  });
  // アカウントの取り違えを防ぐ
  const account = await aws("sts", "get-caller-identity", "--query", "Account");
  if (account !== env.KAERIUCHI_AWS_ACCOUNT.trim())
    fail("ログインしたアカウントが、KAERIUCHI_AWS_ACCOUNT と違います");
  env.CDK_DEFAULT_ACCOUNT = account;
  env.CDK_DEFAULT_REGION = REGION;

  if (process.argv[2] === "destroy") await destroyAll();
  // マージでは、動いているものを新しくするだけ。始める・消したあとに戻すのは、手で動かしたときだけ
  else if (env.GITHUB_EVENT_NAME === "push" && !(await stackStatus("Code")))
    say(
      "β版は動いていないので、何もしません（始めるときは「Deploy」を手で動かす）",
    );
  else await deployApp(env.KAERIUCHI_DOMAIN.trim().toLowerCase());
} catch (e) {
  console.error(
    redact(`\n${e instanceof DeployError ? e.message : (e?.stack ?? e)}`),
  );
  process.exitCode = 1;
}
