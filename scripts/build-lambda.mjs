/**
 * AWS Lambda に置くものを作る（docs/deploy.md）。先に pnpm build（standalone）を行う。
 * - build/web.zip：アプリ。Next.js の standalone の出力・静的なファイルと、入口（lambda/web.cjs）
 * - build/purge/index.js：毎日の削除（lambda/purge.ts を1つのファイルにまとめる）
 * - build/support/index.js：問い合わせのメールの転送（lambda/support.ts。同じくまとめる）
 * - build/ai-logging/index.js：AI の呼び出しの記録の設定（lambda/ai-logging.ts。同じくまとめる）
 *
 * 依存は、つなぎ（シンボリックリンク）のない形で入れておく：
 *   pnpm install --frozen-lockfile --config.node-linker=hoisted
 */
import { execFileSync } from "node:child_process";
import {
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  rmSync,
  statSync,
} from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild-wasm";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const STANDALONE = join(ROOT, ".next/standalone");
const OUT = join(ROOT, "build");
const WEB = join(OUT, "web");
/** Lambda に置ける大きさ（ひろげた後で 512MB）より、ずっと小さく保つ。大きいほど起動が遅くなる */
const MAX_ZIP_MB = 15;

const fail = (message) => {
  console.error(message);
  process.exit(1);
};

if (!existsSync(join(STANDALONE, "server.js")))
  fail("先に pnpm build を実行してください");

rmSync(OUT, { recursive: true, force: true });
mkdirSync(OUT);
cpSync(STANDALONE, WEB, { recursive: true, verbatimSymlinks: true });
cpSync(join(ROOT, ".next/static"), join(WEB, ".next/static"), {
  recursive: true,
});
cpSync(join(ROOT, "public"), join(WEB, "public"), { recursive: true });
copyFileSync(join(ROOT, "lambda/web.cjs"), join(WEB, "index.js"));

// 画像を作り直す部品（sharp。約20MB）は、next/image を使っていないので要らない
for (const unused of ["sharp", "@img"])
  rmSync(join(WEB, "node_modules", unused), { recursive: true, force: true });

const entries = readdirSync(WEB, { recursive: true, withFileTypes: true });
if (entries.some((e) => e.isSymbolicLink()))
  fail(
    "シンボリックリンクがあると、Lambda で動かないことがあります。pnpm install --frozen-lockfile --config.node-linker=hoisted で入れ直してから、作り直してください",
  );
if (entries.some((e) => e.name.startsWith(".env")))
  fail("秘密の値が入るかもしれないファイル（.env）が混ざっています");

// 置いた時刻などを入れない（-X）
execFileSync("zip", ["-qrX", "../web.zip", "."], { cwd: WEB });
const mb = statSync(join(OUT, "web.zip")).size / 1024 ** 2;
if (mb > MAX_ZIP_MB)
  fail(`web.zip が大きすぎます（${mb.toFixed(1)}MB。上限 ${MAX_ZIP_MB}MB）`);

await build({
  entryPoints: {
    "purge/index": join(ROOT, "lambda/purge.ts"),
    "support/index": join(ROOT, "lambda/support.ts"),
    "ai-logging/index": join(ROOT, "lambda/ai-logging.ts"),
  },
  outdir: OUT,
  tsconfig: join(ROOT, "tsconfig.json"),
  bundle: true,
  platform: "node",
  target: "node26",
  format: "cjs",
  minify: true,
  // "server-only" を、サーバーで使うときの空の中身にする
  conditions: ["react-server"],
  logLevel: "warning",
});
console.log(
  `build/web.zip（${mb.toFixed(1)}MB）と build/purge・build/support・build/ai-logging を作りました`,
);
