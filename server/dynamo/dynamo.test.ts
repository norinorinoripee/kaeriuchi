import { CreateTableCommand, DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { PutCommand, ScanCommand } from "@aws-sdk/lib-dynamodb";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { authSuite } from "@/server/auth/auth-suite";
import { DynamoAuthStore } from "@/server/auth/dynamo";
import { ACCOUNT_UNDO_MS, AuthService } from "@/server/auth/service";
import { purge } from "@/server/purge";
import { DynamoSyncStore } from "@/server/sync/dynamo";
import { SyncService } from "@/server/sync/service";
import {
  child,
  G,
  OTHER,
  sheet,
  syncSuite,
  up,
} from "@/server/sync/sync-suite";
import { connect, type Doc, familyConnections } from "./client";
import tables from "./tables.json";

/**
 * DynamoDB の保存先のテスト（U8-TEST-1）。TEST_DYNAMODB_ENDPOINT（手元で動かす DynamoDB）があるときだけ動かす。
 * CI では必ず動かす。
 *   docker run -p 8000:8000 amazon/dynamodb-local
 *   TEST_DYNAMODB_ENDPOINT=http://127.0.0.1:8000 pnpm test
 */
const endpoint = process.env.TEST_DYNAMODB_ENDPOINT;
if (!endpoint && process.env.CI)
  throw new Error("CI では TEST_DYNAMODB_ENDPOINT が要ります");
const region = "ap-northeast-1";
const run = endpoint ? describe : describe.skip;

run("DynamoDB", () => {
  let raw: DynamoDBClient;
  let doc: Doc;

  beforeAll(() => {
    doc = connect({ region, endpoint });
    raw = new DynamoDBClient({
      region,
      endpoint,
      credentials: { accessKeyId: "local", secretAccessKey: "local" },
    });
  });
  afterAll(() => {
    raw.destroy();
    doc.destroy();
  });

  /** テストごとに、本番と同じ形の新しい表を作る */
  async function create(kind: keyof typeof tables) {
    const TableName = `${kind}-${crypto.randomUUID()}`;
    await raw.send(
      new CreateTableCommand({
        TableName,
        BillingMode: "PAY_PER_REQUEST",
        ...(tables[kind] as object as Pick<
          ConstructorParameters<typeof CreateTableCommand>[0],
          "KeySchema" | "AttributeDefinitions"
        >),
      }),
    );
    return TableName;
  }
  const syncStore = async (family: (id: string) => Doc = () => doc) =>
    new DynamoSyncStore({ doc, table: await create("records"), family });
  const authStore = async (deleteRecords = async (_: string) => {}) =>
    new DynamoAuthStore({ doc, table: await create("auth"), deleteRecords });

  authSuite("DynamoDB", () => authStore());
  syncSuite("DynamoDB", () => syncStore());

  describe("同期の順番と、分けて書くとき", () => {
    it("同じ家庭の端末が同時に送っても、1つも抜けずに、順番に入る", async () => {
      const sync = new SyncService(await syncStore());
      await sync.sync(G, 0, [up("child", child("c1"))]);
      let since = 0;
      const received = new Set<string>();
      let writing = true;
      // 書いている間も、ほかの端末が受け取り続ける
      const reader = (async () => {
        for (let last = false; ; last = !writing) {
          const r = await sync.sync(G, since, []);
          since = r.cursor;
          for (const c of r.changes) received.add(c.id);
          if (last && !r.more) return;
        }
      })();
      await Promise.all(
        Array.from({ length: 5 }, (_, device) =>
          sync.sync(
            G,
            0,
            Array.from({ length: 30 }, (_, i) =>
              up("sheet", sheet(`d${device}-${i}`, "c1")),
            ),
          ),
        ),
      );
      writing = false;
      await reader;
      expect(received.size).toBe(151);
      const { sheets } = await sync.exportAll(G);
      expect(sheets).toHaveLength(150);
    });

    it("100件より多い削除と取り消しも、全部に付く。途中で止まっても、もう一度行えば終わる", async () => {
      let failAt = 0;
      let writes = 0;
      // まとめて書く処理の、failAt 回目だけを失敗させる
      const flaky = {
        send: (command: { constructor: { name: string } }) => {
          if (
            command.constructor.name === "TransactWriteCommand" &&
            ++writes === failAt
          )
            throw new Error("止まった");
          return doc.send(command as never);
        },
      } as unknown as Doc;
      const failNext = (n: number) => {
        writes = 0;
        failAt = n;
      };
      const sync = new SyncService(await syncStore(() => flaky));
      await sync.sync(G, 0, [
        up("child", child("c1")),
        ...Array.from({ length: 199 }, (_, i) =>
          up("sheet", sheet(`s${i}`, "c1")),
        ),
      ]);
      await sync.sync(
        G,
        0,
        Array.from({ length: 100 }, (_, i) =>
          up("sheet", sheet(`t${i}`, "c1")),
        ),
      );
      const { sheets } = await sync.exportAll(G);
      expect(sheets).toHaveLength(299);

      failNext(3);
      await expect(sync.deleteChild(G, "c1")).rejects.toThrow("止まった");
      expect((await sync.exportAll(G)).sheets.length).toBeGreaterThan(0);
      await sync.deleteChild(G, "c1");
      expect((await sync.exportAll(G)).sheets).toEqual([]);

      failNext(2);
      await expect(sync.restoreChild(G, "c1")).rejects.toThrow("止まった");
      expect(await sync.restoreChild(G, "c1")).toBe(true);
      const back = await sync.exportAll(G);
      expect(back.sheets).toHaveLength(299);
      expect(back.children).toHaveLength(1);
    });

    it("AI の回数は、同時に来ても上限を超えない", async () => {
      const sync = new SyncService(await syncStore());
      await sync.sync(G, 0, [up("child", child("c1"))]);
      const r = await Promise.all(
        Array.from({ length: 12 }, () => sync.takeAi(G, "c1", "analyze", 5)),
      );
      expect(r.filter((x) => x === "ok")).toHaveLength(5);
    });

    it("大きい記録が多いときも、大きさで分けて書く", async () => {
      const sync = new SyncService(await syncStore());
      const big = (id: string) => ({
        id,
        reason: "other",
        createdDay: "2026-11-15",
        note: "あ".repeat(60_000),
      });
      await sync.sync(
        G,
        0,
        Array.from({ length: 30 }, (_, i) => up("report", big(`r${i}`))),
      );
      const r = await sync.sync(G, 0, []);
      expect(r.cursor).toBe(30);
    });
  });

  it("毎日の削除：アカウントを消して7日たった保護者を、記録・端末・パスキーごと消す", async () => {
    const records = await syncStore();
    const auth = await authStore((id) => records.deleteFamily(id));
    const sync = new SyncService(records);
    const now = Date.now();
    const DAY = 86_400_000;
    for (const [id, deletedAt] of [
      [G, now - 8 * DAY],
      [OTHER, now - DAY],
      ["live", undefined],
    ] as const) {
      await auth.createGuardian({
        id,
        email: `${id}@example.com`,
        createdAt: 0,
        deletedAt,
      });
      await auth.addPasskey({
        id: `p-${id}`,
        guardianId: id,
        publicKey: "x",
        counter: 0,
        createdAt: 0,
      });
      await sync.sync(id, 0, [up("child", { ...child("c1"), guardianId: id })]);
    }
    await auth.saveLinkCode({ hash: "h", guardianId: G, expiresAt: now });
    expect(await purge({ sync, auth, now: () => now })).toEqual({
      records: 0,
      guardians: 1,
    });
    expect(ACCOUNT_UNDO_MS).toBe(7 * DAY);
    expect(await auth.getGuardian(G)).toBeUndefined();
    expect(await auth.findGuardianByEmail(`${G}@example.com`)).toBeUndefined();
    expect(await auth.getPasskey(`p-${G}`)).toBeUndefined();
    expect((await sync.exportAll(G)).children).toEqual([]);
    expect(await auth.getPasskey(`p-${OTHER}`)).toBeDefined();
    expect((await sync.exportAll(OTHER)).children).toHaveLength(1);
    // この保護者のものは、表に1つも残っていない（番号の控えだけは、期限が来れば自動で消える）
    for (const table of [
      (records as unknown as { table: string }).table,
      (auth as unknown as { table: string }).table,
    ]) {
      const { Items } = await doc.send(new ScanCommand({ TableName: table }));
      const left = Items?.filter((i) => JSON.stringify(i).includes(G));
      expect(left?.filter((i) => !String(i.pk).startsWith("LINK#"))).toEqual(
        [],
      );
    }
  });

  it("ログインの値は1回きり：同時に使っても、通るのは1つだけ", async () => {
    const store = await authStore();
    const now = Date.now();
    await store.saveLoginToken({
      hash: "t",
      email: "a@example.com",
      expiresAt: now + 1000,
    });
    const used = await Promise.all(
      Array.from({ length: 5 }, () => store.consumeLoginToken("t", now)),
    );
    expect(used.filter(Boolean)).toHaveLength(1);
    await store.createGuardian({ id: "a", email: "a@x", createdAt: 0 });
    await expect(
      store.createGuardian({ id: "b", email: "a@x", createdAt: 0 }),
    ).rejects.toThrow();
    // ログアウトした端末は、あとから更新が来ても戻らない
    await store.updateSession("gone", { lastSeenDay: "2026-11-15" });
    expect(await store.getSession("gone")).toBeUndefined();
  });

  it("回数の制限は、期間が過ぎたものを数えない。1つの項目が大きくなり続けない", async () => {
    const store = await authStore();
    const start = Date.UTC(2026, 10, 15, 3, 7, 13);
    const window = 5 * 60_000;
    let last = 0;
    for (let i = 0; i < 40; i++)
      last = await store.hit("k", window, start + i * 20_000);
    // 直近5分（20秒ごと）は15回。数える期間は、最大で10分の1だけ短くなる
    expect(last).toBeGreaterThanOrEqual(13);
    expect(last).toBeLessThanOrEqual(15);
    expect(await store.count("k", window, start + 40 * 20_000 + window)).toBe(
      0,
    );
    const { Items } = await doc.send(
      new ScanCommand({
        TableName: (store as unknown as { table: string }).table,
      }),
    );
    for (const i of Items ?? [])
      expect(Object.keys(i).length).toBeLessThanOrEqual(13);
  });

  it("AuthService の削除の取り消しは、記録を戻せなかったら、もう一度やり直せる", async () => {
    const auth = new AuthService({
      store: await authStore(),
      mailer: { showsLinks: true, sendLoginLink: async () => {} } as never,
      appUrl: "https://kaeriuchi.example.jp",
    });
    const login = async () => {
      const { devLink } = await auth.requestLoginLink("a@example.com", "1");
      return auth.verifyLoginLink(devLink?.split("#")[1] ?? "", "1", "");
    };
    const first = await login();
    if (!("session" in first)) throw new Error();
    await auth.deleteAccount(first.session);
    const ticket = async () => {
      const r = await login();
      if (!("restore" in r)) throw new Error("手続き中ではありません");
      return r.restore.ticket;
    };
    await expect(
      auth.restoreAccount(await ticket(), "", async () => {
        throw new Error("止まった");
      }),
    ).rejects.toThrow("止まった");
    const again = await auth.restoreAccount(await ticket(), "");
    expect(again.session.guardianId).toBe(first.session.guardianId);
  });

  it("前の家庭の記録があっても、別の家庭の一覧には混ざらない", async () => {
    const store = await syncStore();
    const table = (store as unknown as { table: string }).table;
    await doc.send(
      new PutCommand({
        TableName: table,
        Item: { pk: OTHER, sk: "R#child#x" },
      }),
    );
    expect((await new SyncService(store).exportAll(G)).children).toEqual([]);
  });
});

describe("家庭ごとの接続（U8-SEC-4）", () => {
  it("家庭ごとに別の接続を作り、同じ家庭では使い回す", () => {
    const base = connect({ region, endpoint: "http://127.0.0.1:1" });
    const family = familyConnections(
      { region, roleArn: "arn:aws:iam::123456789012:role/family" },
      base,
    );
    const a = family("a");
    expect(family("a")).toBe(a);
    expect(family("b")).not.toBe(a);
    for (let i = 0; i < 250; i++) family(`x${i}`);
    expect(family("a")).not.toBe(a);
  });
});
