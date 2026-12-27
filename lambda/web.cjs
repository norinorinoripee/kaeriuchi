/**
 * AWS Lambda（Web Functions）でアプリを動かす入口。パッケージのいちばん上に index.js として置く（scripts/build-lambda.mjs）。
 * Lambda が決めた場所（AWS_LAMBDA_HTTP_ENDPOINT、例：127.0.0.1:8080）で待ち受ける、ふつうの Next.js のサーバー
 */
const [host, port] = (process.env.AWS_LAMBDA_HTTP_ENDPOINT ?? "").split(":");
if (!host || !port) throw new Error("AWS_LAMBDA_HTTP_ENDPOINT がありません");
process.env.HOSTNAME = host;
process.env.PORT = port;
require("./server.js");
