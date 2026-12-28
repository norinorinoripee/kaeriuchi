/**
 * 環境ごとの設定（infrastructure-design.md §1・§2）。
 * 個人のドメイン・メールアドレス・アカウントの番号は、リポジトリに入れない。
 * デプロイのときに、環境変数（docs/deploy.md）から読む。
 */

export const REGION = "ap-northeast-1";
/** CloudFront の証明書は、このリージョンに置く決まり（証明書だけ。データは置かない） */
export const CERT_REGION = "us-east-1";

export interface BedrockModels {
  analyze: string;
  generate: string;
  verify: string;
  grade: string;
}

/** 答える前に考える量（対応していないモデルでは、アプリが無視する） */
export type BedrockReasoning = Record<keyof BedrockModels, string>;

export interface EnvConfig {
  /** スタックの名前の頭（例：KaeriuchiBeta） */
  name: string;
  account: string;
  /** かえりうち用のサブドメイン（Route 53 に任せる。例：kaeriuchi.example.jp） */
  domain: string;
  /** 費用とアラームの知らせを受けるメールアドレス */
  alertEmail: string;
  /** 同意の文・プライバシーポリシーに出す運営者の名前（個人。リポジトリには書かない） */
  operatorName: string;
  /** アプリを動かす箱（1つで同時に何十人も受けられる）の数の上限。使われすぎたときの費用の歯止め */
  maxEnvironments: number;
  /** 費用の知らせ（USD。AWS Budgets は USD で数える。AI の分も入れて、β版は 3,000円 ≒ 20 USD） */
  budgetUsd: number;
  bedrockModels: BedrockModels;
  bedrockReasoning: BedrockReasoning;
  /** アプリの版（git のコミット） */
  version: string;
  /** 送ってあるアプリ（build/web.zip）の、S3 での名前と版（scripts/deploy-beta.mjs が入れる） */
  code: { key: string; versionId: string };
  /** 毎日の削除のプログラムがあるフォルダ（build/purge） */
  purgeDir: string;
  /** 問い合わせのメールを転送するプログラムがあるフォルダ（build/support） */
  supportDir: string;
  /** AI の呼び出しの記録を設定するプログラムがあるフォルダ（build/ai-logging） */
  aiLoggingDir: string;
  /** 消す前だけ true。データの表などの「消せない設定」を外す（scripts/deploy-beta.mjs の destroy） */
  allowDestroy: boolean;
}

export const BETA_DEFAULTS = {
  name: "KaeriuchiBeta",
  maxEnvironments: 3,
  budgetUsd: 20,
} as const satisfies Partial<EnvConfig>;

/** 国外で処理されることがあるもの。日本の中（東京・大阪）だけの "jp." は使える（BR-U2-2） */
const OVERSEAS_PREFIX = /^(?!jp\.)([a-z]{2}|us-gov|apac|global)\./i;

/** "jp." のモデルが処理されるリージョン（東京・大阪） */
export const JP_REGIONS = [REGION, "ap-northeast-3"] as const;

/** 環境変数から β版の設定を作る。足りなければ、何が足りないかを出して止める */
export function betaConfigFromEnv(
  env: Record<string, string | undefined>,
): EnvConfig {
  const need = (key: string) => {
    const v = env[key]?.trim();
    if (!v) throw new Error(`${key} を設定してください（docs/deploy.md）`);
    return v;
  };
  const models: BedrockModels = {
    analyze: need("BEDROCK_MODEL_ANALYZE"),
    generate: need("BEDROCK_MODEL_GENERATE"),
    verify: need("BEDROCK_MODEL_VERIFY"),
    grade: need("BEDROCK_MODEL_GRADE"),
  };
  // アプリの設定（server/config.ts）と同じ確認。デプロイしてから起動に失敗するのを防ぐ
  for (const id of Object.values(models))
    if (OVERSEAS_PREFIX.test(id))
      throw new Error(
        `国外で処理されることがあるモデル ID は使いません（リージョンをまたぐものは "jp." だけ）: ${id}`,
      );
  const reasoningOf = (role: keyof BedrockModels) => {
    const key = `BEDROCK_REASONING_${role.toUpperCase()}`;
    const v = env[key]?.trim() || "off";
    if (!["off", "low", "medium"].includes(v))
      throw new Error(`${key} は off・low・medium のどれかです: ${v}`);
    return v;
  };
  const config: EnvConfig = {
    ...BETA_DEFAULTS,
    account: need("KAERIUCHI_AWS_ACCOUNT"),
    domain: need("KAERIUCHI_DOMAIN").toLowerCase(),
    alertEmail: need("KAERIUCHI_ALERT_EMAIL"),
    operatorName: need("KAERIUCHI_OPERATOR_NAME"),
    bedrockModels: models,
    bedrockReasoning: {
      analyze: reasoningOf("analyze"),
      generate: reasoningOf("generate"),
      verify: reasoningOf("verify"),
      grade: reasoningOf("grade"),
    },
    // アプリを送る前（ドメインと置き場所だけを作るとき）は、仮の値
    version: env.KAERIUCHI_VERSION?.trim() || "bootstrap",
    code: {
      key: env.KAERIUCHI_CODE_KEY?.trim() || "bootstrap",
      versionId: env.KAERIUCHI_CODE_VERSION_ID?.trim() || "bootstrap",
    },
    purgeDir: env.KAERIUCHI_PURGE_DIR?.trim() || "test/fixture",
    supportDir: env.KAERIUCHI_SUPPORT_DIR?.trim() || "test/fixture",
    aiLoggingDir: env.KAERIUCHI_AI_LOGGING_DIR?.trim() || "test/fixture",
    allowDestroy: env.KAERIUCHI_ALLOW_DESTROY === "true",
  };
  // いまの認証情報（AWS_PROFILE）のアカウントが、指定したアカウントと違えば止める（社用と個人用の取り違えを防ぐ）。
  // リージョンは、スタックごとに固定している（証明書のほかは、すべて東京）
  if (env.CDK_DEFAULT_ACCOUNT && env.CDK_DEFAULT_ACCOUNT !== config.account)
    throw new Error(
      `いまの認証情報のアカウント（${env.CDK_DEFAULT_ACCOUNT}）が、KAERIUCHI_AWS_ACCOUNT と違います。AWS_PROFILE を確かめてください`,
    );
  if (!/^\d{12}$/.test(config.account))
    throw new Error("KAERIUCHI_AWS_ACCOUNT は12けたの数字です");
  if (!/^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(config.domain))
    throw new Error(
      `KAERIUCHI_DOMAIN の形が正しくありません: ${config.domain}`,
    );
  return config;
}
