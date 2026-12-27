import {
  type App,
  CrossStackReferences,
  ReferenceStrength,
  Tags,
} from "aws-cdk-lib";
import { AppStack } from "./app";
import { CertStack } from "./cert";
import { CodeStack } from "./code";
import { CERT_REGION, type EnvConfig, REGION } from "./config";
import { DataStack } from "./data";
import { MailStack } from "./mail";
import { OpsStack } from "./ops";
import { ZoneStack } from "./zone";

/**
 * かえりうちの AWS の構成をまとめる（infrastructure-design.md §2）。
 * デプロイの順番：Zone（NS を DNS に足す）→ Code（アプリの zip を送る）→ 残り（docs/deploy.md）
 */
export function buildKaeriuchi(app: App, config: EnvConfig) {
  const env = { account: config.account, region: REGION };
  const n = (s: string) => `${config.name}-${s}`;

  const zone = new ZoneStack(app, n("Zone"), config, { env });
  const cert = new CertStack(app, n("Cert"), config, zone.zone, {
    env: { ...env, region: CERT_REGION },
  });
  // リージョンをまたぐので、値を直接読む形でつなぐ（どちらも、ふだんは消さない・変わらないもの）
  for (const shared of [zone.zone, cert.certificate])
    CrossStackReferences.of(shared).produce(ReferenceStrength.WEAK);
  const code = new CodeStack(app, n("Code"), config, { env });
  const mail = new MailStack(app, n("Mail"), config, zone.zone, { env });
  const data = new DataStack(app, n("Data"), config, { env });
  const appStack = new AppStack(
    app,
    n("App"),
    config,
    {
      code: code.bucket,
      zone: zone.zone,
      certificate: cert.certificate,
      tables: { auth: data.auth, records: data.records },
      mail,
    },
    { env },
  );
  const ops = new OpsStack(app, n("Ops"), config, appStack, mail, { env });

  for (const s of [zone, cert, code, mail, data, appStack, ops]) {
    Tags.of(s).add("app", "kaeriuchi");
    Tags.of(s).add("env", config.name);
  }
  return { zone, cert, code, mail, data, app: appStack, ops };
}
