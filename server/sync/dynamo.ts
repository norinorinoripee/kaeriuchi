import "server-only";
import {
  BatchWriteCommand,
  DeleteCommand,
  GetCommand,
  QueryCommand,
  type QueryCommandInput,
  ScanCommand,
  TransactWriteCommand,
  type TransactWriteCommandInput,
  UpdateCommand,
} from "@aws-sdk/lib-dynamodb";
import { type Doc, isConditionFailed, ttl } from "@/server/dynamo/client";
import type { SyncEntity } from "@/shared/schemas";
import type { NewRecord, StoredRecord, SyncStore, SyncTx } from "./store";

/**
 * 本番の同期の保存先（DynamoDB・nfr-design.md §3）。
 *
 * 1つの表に、家庭（pk = 保護者の ID）ごとに置く。
 * - `R#<種類>#<ID>`：記録。書き込むたびに、家庭の中の通し番号（seq）を付ける
 * - `META`：家庭の通し番号の、いまの値
 * - `AI#<日付>#<子ども>#<API>`：AI の回数（自動で消える）
 *
 * 順番：書き込みは「META が読んだときのままなら」という条件つきで、まとめて行う。
 * ほかの端末の書き込みと重なったら、読むところからやり直す（同じ家庭の書き込みは、必ず1つずつ順番に入る）。
 *
 * DynamoDB がまとめて書けるのは100件までなので、多いときは通し番号の順に分ける。
 * 途中で止まっても、もう一度同じことをすれば続きから入るように、呼ぶ側は「何度行っても同じ結果」にする。
 */

const META = "META";
const RECORD = "R#";
const sortKey = (entity: SyncEntity, id: string) => `${RECORD}${entity}#${id}`;

/** 1回にまとめて書く件数（100件までのうち、1つは META）と大きさ（4MB まで。余裕を見る） */
const CHUNK_ITEMS = 99;
const CHUNK_BYTES = 3_000_000;
const MAX_ATTEMPTS = 10;
const AI_USAGE_KEEP_MS = 3 * 86_400_000;
/** 直前の書き込みが全部見えるかを確かめるのは、書いてからこの時間のうちだけ */
const SETTLE_MS = 10_000;

interface Meta {
  /** 最後に使った通し番号（一覧 bySeq に META が出ないように、seq とは別の名前にする） */
  lastSeq: number;
  /** 最後のまとまり（from より後の番号の、count 件） */
  from: number;
  count: number;
  at: number;
}

interface Item {
  pk: string;
  sk: string;
  entity: SyncEntity;
  id: string;
  version: number;
  updatedAt?: string;
  childId?: string;
  /** 中身（JSON の文字列。項目の名前や型を DynamoDB に合わせて変えないため） */
  payload: string;
  deleted: boolean;
  deletedDay?: string;
  deletedBy?: string;
  /** 報告・採点し直しの、作った日（1年で消すため） */
  reportDay?: string;
  seq: number;
}

const toRecord = (i: Item): StoredRecord => ({
  entity: i.entity,
  id: i.id,
  version: i.version,
  updatedAt: i.updatedAt,
  childId: i.childId,
  payload: JSON.parse(i.payload),
  deleted: i.deleted,
  deletedDay: i.deletedDay,
  deletedBy: i.deletedBy,
  seq: i.seq,
});

const toItem = (pk: string, r: StoredRecord): Item => ({
  pk,
  sk: sortKey(r.entity, r.id),
  entity: r.entity,
  id: r.id,
  version: r.version,
  updatedAt: r.updatedAt,
  childId: r.childId,
  payload: JSON.stringify(r.payload),
  deleted: r.deleted,
  deletedDay: r.deletedDay,
  deletedBy: r.deletedBy,
  reportDay:
    r.entity === "report" || r.entity === "regrade"
      ? String(r.payload.createdDay ?? "")
      : undefined,
  seq: r.seq,
});

const bySeq = (a: { seq: number }, b: { seq: number }) => a.seq - b.seq;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** ほかの書き込みと重なった。読むところからやり直す */
class ConflictError extends Error {}

/** やり直せば通ることがある理由 */
const RETRYABLE = new Set([
  "ConditionalCheckFailed",
  "TransactionConflict",
  "ThrottlingError",
  "ProvisionedThroughputExceeded",
]);

export interface DynamoSyncOptions {
  table: string;
  /** 毎日の削除で使う接続（表の全体を見る） */
  doc: Doc;
  /** その家庭の記録だけに触れる接続（server/dynamo/client.ts） */
  family: (guardianId: string) => Doc;
}

export class DynamoSyncStore implements SyncStore {
  private table: string;

  constructor(private opts: DynamoSyncOptions) {
    this.table = opts.table;
  }

  async transaction<T>(
    guardianId: string,
    fn: (tx: SyncTx) => Promise<T>,
  ): Promise<T> {
    const doc = this.opts.family(guardianId);
    for (let attempt = 1; ; attempt++) {
      try {
        const tx = new FamilyTx(doc, this.table, guardianId);
        await tx.begin();
        const result = await fn(tx);
        await tx.commit();
        return result;
      } catch (e) {
        if (!(e instanceof ConflictError) || attempt >= MAX_ATTEMPTS) throw e;
        // 重なった端末どうしが、また同時にならないように、ばらばらの時間だけ待つ
        await sleep(Math.random() * Math.min(1000, 25 * 2 ** attempt));
      }
    }
  }

  /** その家庭の記録を、すべて本当に消す（アカウントの削除から7日たったとき） */
  async deleteFamily(guardianId: string): Promise<void> {
    const doc = this.opts.family(guardianId);
    for await (const page of query(doc, {
      TableName: this.table,
      ConsistentRead: true,
      KeyConditionExpression: "pk = :pk",
      ExpressionAttributeValues: { ":pk": guardianId },
      ProjectionExpression: "pk, sk",
    }))
      for (let i = 0; i < page.length; i += 25)
        await deleteAll(doc, this.table, page.slice(i, i + 25));
  }

  /** 毎日の削除。表の全体を見る権限のある、毎日の削除の処理からだけ使う */
  async purge(beforeDay: string, reportBeforeDay: string): Promise<number> {
    const { doc } = this.opts;
    const condition = {
      expression:
        "(#deleted = :true AND deletedDay <= :day) OR reportDay <= :reportDay",
      names: { "#deleted": "deleted" },
      values: {
        ":true": true,
        ":day": beforeDay,
        ":reportDay": reportBeforeDay,
      },
    };
    let n = 0;
    const touched = new Set<string>();
    let start: Record<string, unknown> | undefined;
    do {
      const page = await doc.send(
        new ScanCommand({
          TableName: this.table,
          FilterExpression: condition.expression,
          ExpressionAttributeNames: condition.names,
          ExpressionAttributeValues: condition.values,
          ProjectionExpression: "pk, sk",
          ExclusiveStartKey: start,
        }),
      );
      for (const { pk, sk } of page.Items ?? [])
        try {
          // 探してから消すまでの間に取り消されたものは、消さない
          await doc.send(
            new DeleteCommand({
              TableName: this.table,
              Key: { pk, sk },
              ConditionExpression: condition.expression,
              ExpressionAttributeNames: condition.names,
              ExpressionAttributeValues: condition.values,
            }),
          );
          n++;
          touched.add(pk);
        } catch (e) {
          if (!isConditionFailed(e)) throw e;
        }
      start = page.LastEvaluatedKey;
    } while (start);
    // 件数が変わったので、「最後のまとまりが全部見えるか」の確かめを止める
    for (const pk of touched)
      await doc
        .send(
          new UpdateCommand({
            TableName: this.table,
            Key: { pk, sk: META },
            UpdateExpression: "SET #at = :zero",
            ConditionExpression: "attribute_exists(pk)",
            ExpressionAttributeNames: { "#at": "at" },
            ExpressionAttributeValues: { ":zero": 0 },
          }),
        )
        .catch((e) => {
          if (!isConditionFailed(e)) throw e;
        });
    return n;
  }
}

class FamilyTx implements SyncTx {
  private meta: Meta = { lastSeq: 0, from: 0, count: 0, at: 0 };
  private isNew = false;
  private seq = 0;
  /** まだ書いていない変更 */
  private pending = new Map<string, StoredRecord>();
  /** 読んだときの通し番号（書くときに、変わっていないかを確かめる） */
  private seen = new Map<string, number | undefined>();

  constructor(
    private doc: Doc,
    private table: string,
    private pk: string,
  ) {}

  async begin() {
    for (let i = 1; ; i++) {
      const { Item } = await this.doc.send(
        new GetCommand({
          TableName: this.table,
          Key: { pk: this.pk, sk: META },
          ConsistentRead: true,
        }),
      );
      this.isNew = !Item;
      if (Item) this.meta = Item as unknown as Meta;
      this.seq = this.meta.lastSeq;
      if ((await this.settled()) || i >= 5) return;
      await sleep(20 * i);
    }
  }

  /**
   * 直前のまとまりが、全部見えるか。
   * META が新しくなった直後は、同じまとまりのほかの記録が、一覧にまだ出ないことがある。
   * そのまま一覧を返すと、受け取っていない記録を「受け取った」ことにしてしまう
   */
  private async settled(): Promise<boolean> {
    if (Date.now() - this.meta.at > SETTLE_MS) return true;
    let n = 0;
    let start: Record<string, unknown> | undefined;
    do {
      const r = await this.doc.send(
        new QueryCommand({
          ...this.seqRange(this.meta.from, this.meta.lastSeq),
          Select: "COUNT",
          ExclusiveStartKey: start,
        }),
      );
      n += r.Count ?? 0;
      start = r.LastEvaluatedKey;
    } while (start);
    return n >= this.meta.count;
  }

  /** from より後、to までの記録（通し番号の順） */
  private seqRange(from: number, to: number) {
    return {
      TableName: this.table,
      IndexName: "bySeq",
      ConsistentRead: true,
      KeyConditionExpression: "pk = :pk AND seq BETWEEN :from AND :to",
      ExpressionAttributeValues: {
        ":pk": this.pk,
        ":from": from + 1,
        ":to": to,
      },
    } satisfies QueryCommandInput;
  }

  /** 記録の一覧（まだ書いていない変更も入れる） */
  private async list(prefix = RECORD): Promise<StoredRecord[]> {
    const rows = new Map<string, StoredRecord>();
    for await (const page of query(this.doc, {
      TableName: this.table,
      ConsistentRead: true,
      KeyConditionExpression: "pk = :pk AND begins_with(sk, :prefix)",
      ExpressionAttributeValues: { ":pk": this.pk, ":prefix": prefix },
    }))
      for (const item of page as unknown as Item[]) {
        if (!this.pending.has(item.sk)) this.seen.set(item.sk, item.seq);
        rows.set(item.sk, toRecord(item));
      }
    for (const [sk, r] of this.pending)
      if (sk.startsWith(prefix)) rows.set(sk, r);
    return [...rows.values()].sort(bySeq);
  }

  private write(r: NewRecord) {
    this.pending.set(sortKey(r.entity, r.id), { ...r, seq: ++this.seq });
  }

  async get(entity: SyncEntity, id: string) {
    const sk = sortKey(entity, id);
    const waiting = this.pending.get(sk);
    if (waiting) return waiting;
    const { Item } = await this.doc.send(
      new GetCommand({
        TableName: this.table,
        Key: { pk: this.pk, sk },
        ConsistentRead: true,
      }),
    );
    const item = Item as Item | undefined;
    this.seen.set(sk, item?.seq);
    return item && toRecord(item);
  }

  async put(r: NewRecord) {
    this.write(r);
  }

  async markDeleted(day: string, by: string, childId?: string) {
    for (const r of await this.list())
      if (!r.deleted && (!childId || r.childId === childId))
        this.write({ ...r, deleted: true, deletedDay: day, deletedBy: by });
  }

  async restoreDeleted(by: string) {
    const rows = (await this.list()).filter(
      (r) => r.deleted && r.deletedBy === by,
    );
    // 子どもは最後に戻す：途中で止まっても、「取り消せる子ども」に残り、もう一度取り消せる
    const child = (r: StoredRecord) => Number(r.entity === "child");
    for (const r of rows.sort((a, b) => child(a) - child(b)))
      this.write({
        ...r,
        deleted: false,
        deletedDay: undefined,
        deletedBy: undefined,
      });
  }

  async since(after: number, limit: number) {
    const rows: StoredRecord[] = [];
    if (after < this.meta.lastSeq)
      for await (const page of query(this.doc, {
        ...this.seqRange(after, this.meta.lastSeq),
        Limit: limit + this.pending.size,
      })) {
        for (const item of page as unknown as Item[])
          if (!this.pending.has(item.sk)) rows.push(toRecord(item));
        if (rows.length >= limit) break;
      }
    const written = [...this.pending.values()].filter((r) => r.seq > after);
    return [...rows, ...written.sort(bySeq)].slice(0, limit);
  }

  async all() {
    return (await this.list()).filter((r) => !r.deleted);
  }

  async deletedChildren() {
    return (await this.list(sortKey("child", ""))).filter((r) => r.deleted);
  }

  /** ほかの書き込みとは別に、その場で数える（同時に来ても、上限を超えない） */
  async takeAiUsage(
    childId: string,
    day: string,
    route: string,
    limit: number,
  ) {
    try {
      await this.doc.send(
        new UpdateCommand({
          TableName: this.table,
          Key: { pk: this.pk, sk: `AI#${day}#${childId}#${route}` },
          UpdateExpression: "ADD #n :one SET expires = :expires",
          ConditionExpression: "attribute_not_exists(#n) OR #n < :limit",
          ExpressionAttributeNames: { "#n": "n" },
          ExpressionAttributeValues: {
            ":one": 1,
            ":limit": limit,
            ":expires": ttl(Date.parse(day) + AI_USAGE_KEEP_MS),
          },
        }),
      );
      return true;
    } catch (e) {
      if (isConditionFailed(e)) return false;
      throw e;
    }
  }

  /** 書いていない変更を、通し番号の順に、まとめて書く */
  async commit() {
    let chunk: Item[] = [];
    let bytes = 0;
    for (const r of [...this.pending.values()].sort(bySeq)) {
      const item = toItem(this.pk, r);
      const size = Buffer.byteLength(item.payload) + 1000;
      if (chunk.length >= CHUNK_ITEMS || bytes + size > CHUNK_BYTES) {
        await this.writeChunk(chunk);
        chunk = [];
        bytes = 0;
      }
      chunk.push(item);
      bytes += size;
    }
    if (chunk.length > 0) await this.writeChunk(chunk);
  }

  private async writeChunk(items: Item[]) {
    const next: Meta = {
      lastSeq: (items.at(-1) as Item).seq,
      from: this.meta.lastSeq,
      count: items.length,
      at: Date.now(),
    };
    /** 読んだときのままか（なかったものは、いまもないか） */
    const unchanged = (attribute: string, value: number | undefined) =>
      value === undefined
        ? { ConditionExpression: "attribute_not_exists(pk)" }
        : {
            ConditionExpression: `${attribute} = :value`,
            ExpressionAttributeValues: { ":value": value },
          };
    const writes: TransactWriteCommandInput["TransactItems"] = [
      {
        Put: {
          TableName: this.table,
          Item: { pk: this.pk, sk: META, ...next },
          ...unchanged("lastSeq", this.isNew ? undefined : this.meta.lastSeq),
        },
      },
      ...items.map((item) => ({
        Put: {
          TableName: this.table,
          Item: item,
          ...(this.seen.has(item.sk)
            ? unchanged("seq", this.seen.get(item.sk))
            : {}),
        },
      })),
    ];
    try {
      await this.doc.send(new TransactWriteCommand({ TransactItems: writes }));
    } catch (e) {
      const reasons = (e as { CancellationReasons?: { Code?: string }[] })
        .CancellationReasons;
      if (reasons?.some((r) => RETRYABLE.has(r.Code ?? "")))
        throw new ConflictError("ほかの書き込みと重なりました");
      throw e;
    }
    this.meta = next;
    this.isNew = false;
  }
}

/** 一覧を、最後のページまで読む */
async function* query(doc: Doc, input: QueryCommandInput) {
  let start: Record<string, unknown> | undefined;
  do {
    const r = await doc.send(
      new QueryCommand({ ...input, ExclusiveStartKey: start }),
    );
    yield r.Items ?? [];
    start = r.LastEvaluatedKey;
  } while (start);
}

/** 25件までを消す。一度に消しきれなかったものは、待ってからやり直す */
async function deleteAll(
  doc: Doc,
  table: string,
  keys: Record<string, unknown>[],
) {
  let rest: NonNullable<
    ConstructorParameters<typeof BatchWriteCommand>[0]["RequestItems"]
  > = { [table]: keys.map((Key) => ({ DeleteRequest: { Key } })) };
  for (let i = 1; Object.keys(rest).length > 0; i++) {
    if (i > MAX_ATTEMPTS) throw new Error("記録を消しきれませんでした");
    if (i > 1) await sleep(25 * 2 ** i);
    const r = await doc.send(new BatchWriteCommand({ RequestItems: rest }));
    rest = r.UnprocessedItems ?? {};
  }
}
