import type { Metadata } from "next";
import type { StaticImageData } from "next/image";
import type { ReactNode } from "react";
import { mistakeType } from "@/client/ai/catalog";
import { Monster } from "@/components/battle/monster";
import { LinkButton } from "@/components/ui";
import screen from "@/content/mistake-types/screen.json";
import { getConfig, operatorOf } from "@/server/config";
import battleImage from "./images/about-battle.webp";
import captureImage from "./images/about-capture.webp";
import ogImage from "./images/about-og.png";
import winImage from "./images/about-win.webp";

const title = "かえりうち｜まちがえた問題と、もう一度たたかうアプリ";
const description =
  "宿題やテストでまちがえた問題を撮ると、AI が似た問題を作ります。解いて、ミスモンをかえりうちに。小学1年〜中学3年向けです。";

export function generateMetadata(): Metadata {
  return {
    metadataBase: new URL(getConfig().APP_URL),
    title,
    description,
    // β版は知り合いの家庭だけで使うので、検索の結果には出さない
    robots: { index: false, follow: false },
    openGraph: {
      title,
      description,
      type: "website",
      locale: "ja_JP",
      images: [
        { url: ogImage.src, width: ogImage.width, height: ogImage.height },
      ],
    },
  };
}

const STEPS: {
  title: string;
  text: string;
  image: StaticImageData;
  alt: string;
}[] = [
  {
    title: "まちがえた問題を撮って、囲む",
    text: "プリントを撮り、まちがえた問題を指で囲みます。一度に10問まで選べます。",
    image: captureImage,
    alt: "分数のプリントの写真で、まちがえた2問を四角で囲んだ画面",
  },
  {
    title: "似た問題で、ミスモンとたたかう",
    text: "AI が、まちがえ方に合わせた問題を作ります。正解するとダメージ。困ったらヒントも見られます。",
    image: battleImage,
    alt: "問題に正解して、ミスモンに100のダメージを与えた画面",
  },
  {
    title: "解ききったら、げきは",
    text: "最初のまちがいと正しい答えを、ここで見直します。倒したミスモンも、忘れかけたころにまた現れます。",
    image: winImage,
    alt: "ミスモンをげきはして、最初のまちがいと正解を見直す画面",
  },
];

const MONSTERS = [
  "math.carry.missing",
  "english.verb.third-person-s",
  "science.moon.phase",
  "social.prefecture.capital",
];

const PROMISES = [
  {
    title: "写真は残しません",
    text: "AI に送るのは、囲んだ部分だけです。読み取りが終わったら消します。",
  },
  {
    title: "本名も学校名も聞きません",
    text: "登録するのはニックネーム・学年・アバターだけ。写真に名前が写っていたら、送る前に塗りつぶせます。",
  },
  {
    title: "ほかのご家庭からは見えません",
    text: "記録はご家庭ごとに分けて、国内に保存します。",
  },
  {
    title: "広告はありません",
    text: "宣伝のメールも送りません。記録は、保護者メニューからいつでも消せます。",
  },
];

function Section({
  id,
  title,
  children,
}: {
  id?: string;
  title: string;
  children: ReactNode;
}) {
  return (
    <section
      id={id}
      className="mx-auto flex w-full max-w-4xl scroll-mt-4 flex-col gap-6 px-5 py-12"
    >
      <h2 className="text-2xl font-bold text-balance md:text-3xl">{title}</h2>
      {children}
    </section>
  );
}

/** 紹介ページ（ログインしていなくても読める）。家族や知り合いに、このページのリンクを送る */
export default function About() {
  const { supportEmail } = operatorOf(getConfig());
  return (
    <main className="about min-h-dvh">
      <header className="mx-auto flex w-full max-w-4xl flex-col items-center gap-6 px-5 pt-12 pb-10 text-center">
        <p className="font-bold text-primary">かえりうち</p>
        <h1 className="text-3xl leading-snug font-bold md:text-5xl">
          <span className="inline-block">まちがえた問題と、</span>
          <span className="inline-block">もう一度たたかおう。</span>
        </h1>
        <Monster typeId="math.carry.missing" size={260} motion="appear" />
        <p className="max-w-xl md:text-lg">
          宿題やテストでまちがえた問題を撮ると、AI
          が似た問題を作ります。解いて、まちがいのモンスター「ミスモン」をかえりうちにするアプリです。
        </p>
        <p className="text-sm text-muted">
          小学1年〜中学3年／算数・数学、国語、英語、理科、社会
        </p>
        <div className="flex w-full max-w-sm flex-col gap-3">
          <LinkButton href="/">はじめる</LinkButton>
          <a
            href="#start"
            className="tap flex items-center justify-center font-bold underline"
          >
            始め方を見る
          </a>
        </div>
      </header>

      <Section title="遊び方">
        <ol className="grid gap-10 md:grid-cols-3 md:gap-6">
          {STEPS.map((s, i) => (
            <li key={s.title} className="flex flex-col gap-3">
              <h3 className="text-lg font-bold">
                {i + 1}. {s.title}
              </h3>
              <p>{s.text}</p>
              {/* biome-ignore lint/performance/noImgElement: 画像は先に縮めてあり、サーバーでの変換は使わない（next.config.ts） */}
              <img
                src={s.image.src}
                width={s.image.width}
                height={s.image.height}
                alt={s.alt}
                loading="lazy"
                className="mx-auto w-full max-w-72 rounded-3xl border border-line md:mt-auto"
              />
            </li>
          ))}
        </ol>
      </Section>

      <Section title={`まちがえ方ごとに、${screen.types.length}種類のミスモン`}>
        <p>
          「繰り上がりを忘れた」「三単現の s
          が抜けた」など、まちがえ方によって現れるミスモンが変わります。倒すと図鑑にカードが増えます。
        </p>
        <ul className="grid grid-cols-2 gap-3 md:grid-cols-4">
          {MONSTERS.map((id) => {
            const t = mistakeType(id);
            return (
              <li
                key={id}
                className="card flex flex-col items-center gap-2 p-4 text-center"
              >
                <Monster typeId={id} size={140} motion="none" />
                <p className="font-bold">{t.monster}</p>
                <p className="text-sm text-muted">{t.label}</p>
              </li>
            );
          })}
        </ul>
      </Section>

      <Section title="おうちの方へ">
        <dl className="grid gap-6 md:grid-cols-2">
          {PROMISES.map((p) => (
            <div key={p.title}>
              <dt className="text-lg font-bold">{p.title}</dt>
              <dd>{p.text}</dd>
            </div>
          ))}
        </dl>
        <LinkButton href="/privacy" variant="secondary" className="self-start">
          プライバシーポリシーを読む
        </LinkButton>
      </Section>

      <Section id="start" title="始め方">
        <p>
          最初の設定は、保護者の方がしてください。アプリストアからのダウンロードは要りません。
        </p>
        <ol className="flex list-decimal flex-col gap-4 pl-6">
          <li>
            <strong>
              Android は Chrome、iPhone・iPad は Safari
              で、このページを開きます。
            </strong>
            <br />
            LINE
            の中で開いているときは、メニューから、いつものブラウザで開き直してください。
          </li>
          <li>
            <strong>
              「はじめる」を押して、保護者の方のメールアドレスを入れます。
            </strong>
            <br />
            届いたメールのリンクを、15分以内に開きます。見当たらないときは、迷惑メールのフォルダも見てください。
          </li>
          <li>
            <strong>説明を読んで同意し、保護者用の6桁の番号を決めます。</strong>
            <br />
            保護者メニューを開くときに使います。
          </li>
          <li>
            <strong>お子さまの学年とニックネームを入れます。</strong>
            <br />
            本名は使わないでください。
          </li>
          <li>
            <strong>ホーム画面に追加します。</strong>
            <br />
            Android は、Chrome
            のメニュー（︙）から「ホーム画面に追加」か「アプリをインストール」。iPhone・iPad
            は、共有ボタン（□に↑）から「ホーム画面に追加」です。
          </li>
        </ol>
        <p>
          Android
          では、はじめて写真を撮るときに「カメラの許可」を聞かれます。許可すると、アプリの中でそのまま撮れます。
        </p>
        <LinkButton href="/" className="w-full max-w-sm self-center">
          はじめる
        </LinkButton>
      </Section>

      <Section title="お試し版（β版）です">
        <ul className="flex list-disc flex-col gap-2 pl-6">
          <li>いまは、知り合いのご家庭にだけ使っていただいています。</li>
          <li>
            AI
            が作る問題や答えは、まちがっていることがあります。おかしいと思ったら、画面の「あれ？おかしいかも」から教えてください。
          </li>
          <li>
            Android
            は、実際の機種での確認がまだ終わっていません。うまく動かないときは、機種の名前と一緒に教えてください。
          </li>
          <li>写真の読み取りと問題作りには、インターネットが必要です。</li>
        </ul>
        <p>
          困ったときの連絡先：
          <a
            href={`mailto:${supportEmail}`}
            className="font-bold break-all underline"
          >
            {supportEmail}
          </a>
        </p>
      </Section>
    </main>
  );
}
