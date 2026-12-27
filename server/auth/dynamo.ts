import "server-only";
import {
  BatchGetCommand,
  DeleteCommand,
  GetCommand,
  PutCommand,
  QueryCommand,
  ScanCommand,
  TransactWriteCommand,
  UpdateCommand,
} from "@aws-sdk/lib-dynamodb";
import { type Doc, isConditionFailed, ttl } from "@/server/dynamo/client";
import type {
  AuthStore,
  StoredGuardian,
  StoredPasskey,
  StoredSession,
} from "./store";

/**
 * 本番のログインの保存先（DynamoDB・nfr-design.md §3）。保存するのはハッシュだけ（U8-SEC-1）。
 *
 * 値そのもの（ログインの前は、どの家庭かわからないので、値で探す）：
 * - `SESSION#<ハッシュ>`・`PASSKEY#<ID>`・`TOKEN#<ハッシュ>`・`LINK#<ハッシュ>`・`CHALLENGE#<鍵>`・`HITS#<鍵>#<期間>`
 * - `EMAIL#<アドレス>`：どの保護者か（同じアドレスで2つ作れないようにする）
 * 保護者ごとの一覧（pk = `GUARDIAN#<ID>`）：
 * - `PROFILE`（保護者）・`SESSION#…`・`PASSKEY#…`（どの値があるか）・`LINK`（いま使える番号は1つだけ）
 *
 * 期限の切れたものは DynamoDB が自動で消すが、数日遅れることがあるので、読むときにも必ず期限を確かめる
 */

const SELF = "-";
const PROFILE = "PROFILE";
const LINK = "LINK";
const guardianKey = (id: string) => `GUARDIAN#${id}`;
const sessionKey = (hash: string) => `SESSION#${hash}`;
const passkeyKey = (id: string) => `PASSKEY#${id}`;
const emailKey = (email: string) => `EMAIL#${email}`;
const single = (pk: string) => ({ pk, sk: SELF });

/** 回数を数える期間を、いくつに分けて数えるか（上限の期間は、最大でこの1つ分だけ短くなる） */
const SLICES = 10;
const DAY = 86_400_000;

const pick = <T>(item: Record<string, unknown>): T => {
  const { pk: _pk, sk: _sk, expires: _expires, ...rest } = item;
  return rest as T;
};

export interface DynamoAuthOptions {
  doc: Doc;
  table: string;
  /** 保護者を消すときに、同期した記録も消す */
  deleteRecords: (guardianId: string) => Promise<void>;
}

export class DynamoAuthStore implements AuthStore {
  private doc: Doc;
  private table: string;

  constructor(private opts: DynamoAuthOptions) {
    this.doc = opts.doc;
    this.table = opts.table;
  }

  /* ---------- 共通の読み書き ---------- */

  private async read<T>(key: { pk: string; sk: string }) {
    const { Item } = await this.doc.send(
      new GetCommand({ TableName: this.table, Key: key, ConsistentRead: true }),
    );
    return Item && pick<T>(Item);
  }

  private async write(item: Record<string, unknown>) {
    await this.doc.send(new PutCommand({ TableName: this.table, Item: item }));
  }

  /** 消して、消したものを返す（同時に来ても、受け取れるのは1回だけ） */
  private async take<T>(key: {
    pk: string;
    sk: string;
  }): Promise<T | undefined> {
    try {
      const { Attributes } = await this.doc.send(
        new DeleteCommand({
          TableName: this.table,
          Key: key,
          ConditionExpression: "attribute_exists(pk)",
          ReturnValues: "ALL_OLD",
        }),
      );
      return Attributes && pick<T>(Attributes);
    } catch (e) {
      if (isConditionFailed(e)) return undefined;
      throw e;
    }
  }

  /** あるものだけを書きかえる（消えたものを、作り直さない） */
  private async patch(
    key: { pk: string; sk: string },
    values: Record<string, unknown>,
  ): Promise<Record<string, unknown> | undefined> {
    const names = Object.keys(values).filter((k) => values[k] !== undefined);
    if (names.length === 0) return undefined;
    const set = names.filter((k) => values[k] !== null);
    const remove = names.filter((k) => values[k] === null);
    const list = (keys: string[], f: (k: string) => string) =>
      keys.map(f).join(", ");
    try {
      const { Attributes } = await this.doc.send(
        new UpdateCommand({
          TableName: this.table,
          Key: key,
          UpdateExpression: [
            set.length > 0 && `SET ${list(set, (k) => `#${k} = :${k}`)}`,
            remove.length > 0 && `REMOVE ${list(remove, (k) => `#${k}`)}`,
          ]
            .filter(Boolean)
            .join(" "),
          ConditionExpression: "attribute_exists(pk)",
          ExpressionAttributeNames: Object.fromEntries(
            names.map((k) => [`#${k}`, k]),
          ),
          ...(set.length > 0
            ? {
                ExpressionAttributeValues: Object.fromEntries(
                  set.map((k) => [`:${k}`, values[k]]),
                ),
              }
            : {}),
          ReturnValues: "ALL_NEW",
        }),
      );
      return Attributes;
    } catch (e) {
      if (isConditionFailed(e)) return undefined;
      throw e;
    }
  }

  /** 保護者の一覧にある、種類ごとの鍵 */
  private async children(guardianId: string, prefix = ""): Promise<string[]> {
    const keys: string[] = [];
    let start: Record<string, unknown> | undefined;
    do {
      const r = await this.doc.send(
        new QueryCommand({
          TableName: this.table,
          ConsistentRead: true,
          KeyConditionExpression: prefix
            ? "pk = :pk AND begins_with(sk, :prefix)"
            : "pk = :pk",
          ExpressionAttributeValues: {
            ":pk": guardianKey(guardianId),
            ...(prefix ? { ":prefix": prefix } : {}),
          },
          ProjectionExpression: "sk",
          ExclusiveStartKey: start,
        }),
      );
      for (const i of r.Items ?? []) keys.push(i.sk);
      start = r.LastEvaluatedKey;
    } while (start);
    return keys;
  }

  /** 一覧にある値を、まとめて読む（古い順） */
  private async readChildren<T extends { createdAt: number }>(
    guardianId: string,
    prefix: string,
  ): Promise<T[]> {
    const keys = await this.children(guardianId, prefix);
    const items: T[] = [];
    // 1回に読めるのは100件まで
    for (let i = 0; i < keys.length; i += 100) {
      let request: Record<
        string,
        { Keys: Record<string, unknown>[]; ConsistentRead?: boolean }
      > = {
        [this.table]: {
          Keys: keys.slice(i, i + 100).map(single),
          ConsistentRead: true,
        },
      };
      while (Object.keys(request).length > 0) {
        const r = await this.doc.send(
          new BatchGetCommand({ RequestItems: request }),
        );
        for (const item of r.Responses?.[this.table] ?? [])
          items.push(pick<T>(item));
        request = (r.UnprocessedKeys ?? {}) as typeof request;
      }
    }
    return items.sort((a, b) => a.createdAt - b.createdAt);
  }

  /** 値と、保護者の一覧の両方に書く（片方だけにならないように、まとめて書く） */
  private async writeChild(
    key: string,
    guardianId: string,
    value: object,
    expiresAt?: number,
  ) {
    const expires = expiresAt === undefined ? undefined : ttl(expiresAt);
    await this.doc.send(
      new TransactWriteCommand({
        TransactItems: [
          {
            Put: {
              TableName: this.table,
              Item: { ...single(key), ...value, expires },
              // ほかの保護者のものを、上書きしない
              ConditionExpression: "attribute_not_exists(pk)",
            },
          },
          {
            Put: {
              TableName: this.table,
              Item: { pk: guardianKey(guardianId), sk: key, expires },
            },
          },
        ],
      }),
    );
  }

  private async deleteChild(key: string, guardianId: string) {
    await this.doc.send(
      new TransactWriteCommand({
        TransactItems: [
          { Delete: { TableName: this.table, Key: single(key) } },
          {
            Delete: {
              TableName: this.table,
              Key: { pk: guardianKey(guardianId), sk: key },
            },
          },
        ],
      }),
    );
  }

  /* ---------- 保護者 ---------- */

  async findGuardianByEmail(email: string) {
    const r = await this.read<{ guardianId: string }>(single(emailKey(email)));
    return r && this.getGuardian(r.guardianId);
  }

  async getGuardian(id: string) {
    return this.read<StoredGuardian>({ pk: guardianKey(id), sk: PROFILE });
  }

  async createGuardian(g: StoredGuardian) {
    await this.doc.send(
      new TransactWriteCommand({
        TransactItems: [
          {
            Put: {
              TableName: this.table,
              Item: { ...single(emailKey(g.email)), guardianId: g.id },
              ConditionExpression: "attribute_not_exists(pk)",
            },
          },
          {
            Put: {
              TableName: this.table,
              Item: { pk: guardianKey(g.id), sk: PROFILE, ...g },
              ConditionExpression: "attribute_not_exists(pk)",
            },
          },
        ],
      }),
    );
  }

  async setGuardianDeleted(id: string, at: number | null) {
    await this.patch({ pk: guardianKey(id), sk: PROFILE }, { deletedAt: at });
  }

  /** 保護者は最後に消す（途中で止まっても、次の毎日の削除で続きから消せる） */
  async deleteGuardian(id: string) {
    const guardian = await this.getGuardian(id);
    await this.opts.deleteRecords(id);
    for (const sk of await this.children(id))
      if (sk === LINK) await this.take({ pk: guardianKey(id), sk });
      else if (sk !== PROFILE) await this.deleteChild(sk, id);
    if (!guardian) return;
    await this.doc.send(
      new TransactWriteCommand({
        TransactItems: [
          {
            Delete: {
              TableName: this.table,
              Key: single(emailKey(guardian.email)),
            },
          },
          {
            Delete: {
              TableName: this.table,
              Key: { pk: guardianKey(id), sk: PROFILE },
            },
          },
        ],
      }),
    );
  }

  /**
   * 毎日の削除：削除の印が beforeMs 以前の保護者を、本当に消す。消した数を返す。
   * 表の全体を見るので、毎日の削除の処理からだけ使う
   */
  async purgeGuardians(beforeMs: number): Promise<number> {
    let n = 0;
    let start: Record<string, unknown> | undefined;
    do {
      const r = await this.doc.send(
        new ScanCommand({
          TableName: this.table,
          FilterExpression: "sk = :profile AND deletedAt <= :before",
          ExpressionAttributeValues: {
            ":profile": PROFILE,
            ":before": beforeMs,
          },
          ProjectionExpression: "id",
          ExclusiveStartKey: start,
        }),
      );
      for (const { id } of r.Items ?? []) {
        await this.deleteGuardian(id);
        n++;
      }
      start = r.LastEvaluatedKey;
    } while (start);
    return n;
  }

  /* ---------- 1回きりの値 ---------- */

  async saveLoginToken(t: { hash: string; email: string; expiresAt: number }) {
    await this.write({
      ...single(`TOKEN#${t.hash}`),
      ...t,
      expires: ttl(t.expiresAt),
    });
  }

  async consumeLoginToken(hash: string, now: number) {
    const t = await this.take<{ email: string; expiresAt: number }>(
      single(`TOKEN#${hash}`),
    );
    return t && t.expiresAt > now ? t.email : undefined;
  }

  async saveLinkCode(c: {
    hash: string;
    guardianId: string;
    expiresAt: number;
  }) {
    const expires = ttl(c.expiresAt);
    await this.doc.send(
      new TransactWriteCommand({
        TransactItems: [
          {
            Put: {
              TableName: this.table,
              Item: {
                ...single(`LINK#${c.hash}`),
                guardianId: c.guardianId,
                expires,
              },
            },
          },
          // いま使える番号は、ここに書いたものだけ（出し直すと、前の番号は使えなくなる）
          {
            Put: {
              TableName: this.table,
              Item: {
                pk: guardianKey(c.guardianId),
                sk: LINK,
                hash: c.hash,
                expiresAt: c.expiresAt,
                expires,
              },
            },
          },
        ],
      }),
    );
  }

  async consumeLinkCode(hash: string, now: number) {
    const code = await this.take<{ guardianId: string }>(
      single(`LINK#${hash}`),
    );
    if (!code) return undefined;
    try {
      await this.doc.send(
        new DeleteCommand({
          TableName: this.table,
          Key: { pk: guardianKey(code.guardianId), sk: LINK },
          ConditionExpression: "#hash = :hash AND expiresAt > :now",
          ExpressionAttributeNames: { "#hash": "hash" },
          ExpressionAttributeValues: { ":hash": hash, ":now": now },
        }),
      );
      return code.guardianId;
    } catch (e) {
      if (isConditionFailed(e)) return undefined;
      throw e;
    }
  }

  async saveChallenge(key: string, challenge: string, expiresAt: number) {
    await this.write({
      ...single(`CHALLENGE#${key}`),
      challenge,
      expiresAt,
      expires: ttl(expiresAt),
    });
  }

  async takeChallenge(key: string, now: number) {
    const c = await this.take<{ challenge: string; expiresAt: number }>(
      single(`CHALLENGE#${key}`),
    );
    return c && c.expiresAt > now ? c.challenge : undefined;
  }

  /* ---------- セッション ---------- */

  async createSession(s: StoredSession) {
    await this.writeChild(sessionKey(s.hash), s.guardianId, s, s.expiresAt);
  }

  async getSession(hash: string) {
    return this.read<StoredSession>(single(sessionKey(hash)));
  }

  async updateSession(hash: string, patch: Partial<StoredSession>) {
    const key = sessionKey(hash);
    const expires =
      patch.expiresAt === undefined ? undefined : ttl(patch.expiresAt);
    const s = await this.patch(single(key), { ...patch, expires });
    // 期限を延ばしたら、一覧のほうの自動で消える時刻も延ばす
    if (s && expires !== undefined)
      await this.patch(
        { pk: guardianKey(s.guardianId as string), sk: key },
        { expires },
      );
  }

  async deleteSession(hash: string) {
    const s = await this.getSession(hash);
    if (s) await this.deleteChild(sessionKey(hash), s.guardianId);
  }

  async listSessions(guardianId: string) {
    return this.readChildren<StoredSession>(guardianId, sessionKey(""));
  }

  async deleteSessionsOf(guardianId: string, deviceId?: string) {
    for (const s of await this.listSessions(guardianId))
      if (!deviceId || s.deviceId === deviceId)
        await this.deleteChild(sessionKey(s.hash), guardianId);
  }

  /* ---------- パスキー ---------- */

  async addPasskey(p: StoredPasskey) {
    await this.writeChild(passkeyKey(p.id), p.guardianId, p);
  }

  async getPasskey(id: string) {
    return this.read<StoredPasskey>(single(passkeyKey(id)));
  }

  async listPasskeys(guardianId: string) {
    return this.readChildren<StoredPasskey>(guardianId, passkeyKey(""));
  }

  async updatePasskeyCounter(id: string, counter: number) {
    await this.patch(single(passkeyKey(id)), { counter });
  }

  /* ---------- 回数の制限（U8-SEC-6） ---------- */

  /**
   * 期間を10個に分けて数え、直近の期間に全部が入るものだけを足す。
   * 1回ずつ時刻を残すと、大量に来たときに1つの項目が大きくなり続けるため
   */
  private slices(key: string, windowMs: number, now: number) {
    const size = windowMs / SLICES;
    const current = Math.floor(now / size);
    const oldest = Math.floor((now - windowMs) / size) + 1;
    const block = (slice: number) => Math.floor(slice / SLICES);
    return {
      current: {
        key: single(`HITS#${key}#${windowMs}#${block(current)}`),
        name: `n${current % SLICES}`,
      },
      previous: single(`HITS#${key}#${windowMs}#${block(current) - 1}`),
      /** 期間の中の回数を足す */
      sum: (
        now?: Record<string, unknown>,
        before?: Record<string, unknown>,
      ) => {
        let n = 0;
        for (let s = oldest; s <= current; s++) {
          const item = block(s) === block(current) ? now : before;
          n += Number(item?.[`n${s % SLICES}`] ?? 0);
        }
        return n;
      },
    };
  }

  async hit(key: string, windowMs: number, now: number) {
    const s = this.slices(key, windowMs, now);
    const [{ Attributes }, before] = await Promise.all([
      this.doc.send(
        new UpdateCommand({
          TableName: this.table,
          Key: s.current.key,
          UpdateExpression: "ADD #n :one SET expires = :expires",
          ExpressionAttributeNames: { "#n": s.current.name },
          ExpressionAttributeValues: {
            ":one": 1,
            ":expires": ttl(now + 2 * windowMs + DAY),
          },
          ReturnValues: "ALL_NEW",
        }),
      ),
      this.read<Record<string, unknown>>(s.previous),
    ]);
    return s.sum(Attributes, before);
  }

  async count(key: string, windowMs: number, now: number) {
    const s = this.slices(key, windowMs, now);
    const [current, before] = await Promise.all([
      this.read<Record<string, unknown>>(s.current.key),
      this.read<Record<string, unknown>>(s.previous),
    ]);
    return s.sum(current, before);
  }
}
