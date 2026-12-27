import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Mistake } from "@/shared/battle";
import type { VerifiedProblem } from "@/shared/problem";
import { changeMistakeType, createMistake } from "../store/battle-repo";
import { KaeriuchiDB, setDBForTesting } from "../store/db";
import { createSheet } from "../store/game-repo";
import {
  createChild,
  deleteAllLocalData,
  deleteChild,
  devSignIn,
  pendingOutbox,
} from "../store/repo";
import { ApiError, type generate } from "./api";
import * as mod from "./prepare";

type Generate = typeof generate;

/** 頼まれた分を溜めておき、テストから1問ずつ届ける */
interface Call {
  input: Parameters<Generate>[0];
  signal?: AbortSignal;
  send: (prompt: string) => void | Promise<void>;
  finish: () => void;
  fail: (e: unknown) => void;
}
let calls: Call[] = [];
vi.mock("./api", async (original) => ({
  ...(await original<typeof import("./api")>()),
  generate: ((input, onProblem, signal) =>
    new Promise((resolve, reject) => {
      calls.push({
        input,
        signal,
        send: (prompt) => onProblem(problem(prompt)),
        finish: () => resolve({ verified: 0, timedOut: false }),
        fail: reject,
      });
      signal?.addEventListener("abort", () => reject(signal.reason));
    })) as Generate,
}));

const problem = (prompt: string): VerifiedProblem => ({
  role: "same-type",
  prompt,
  format: { kind: "numeric" },
  answer: "1",
  hints: ["h1", "h2"],
  explanation: "e",
  verification: {
    method: "arith",
    regenerations: 0,
    promptVersion: "generate@6",
    verifierPromptVersion: "solve@5",
    provider: "mock",
    model: "m",
    verifierModel: "v",
  },
});

let db: KaeriuchiDB;
let childId: string;
let sheetId: string;

const add = () =>
  createMistake({
    childId,
    sheetId,
    grade: "e5",
    subject: "math",
    question: "1/2 + 1/3 = ?",
    childAnswer: "2/5",
    correctAnswer: "5/6",
    classified: {
      mistakeTypeId: "math.fraction.add-denominators",
      unit: "分数",
      explanation: "e",
    },
    classifiedBy: { provider: "mock", model: "m", promptVersion: "c" },
  });

const until = (n: number) =>
  vi.waitFor(() => expect(calls).toHaveLength(n), { interval: 2 });
const saved = (m: Mistake) =>
  vi.waitFor(async () => expect(await db.prepared.get(m.id)).toBeDefined(), {
    interval: 2,
  });

/** バトルを始める */
function battle(mistake: Mistake, mode: "first" | "revisit" = "first") {
  const got: string[] = [];
  const ctrl = new AbortController();
  const done = mod.battleProblems(
    { mistake, grade: "e5", mode },
    async (p) => {
      await new Promise((r) => setTimeout(r, 1));
      got.push(p.prompt);
    },
    ctrl.signal,
  );
  return { got, ctrl, done };
}

async function prepared(m: Mistake) {
  mod.prepareProblems([m]);
  await until(1);
  for (const p of ["a", "b", "c"]) await calls[0].send(p);
  calls[0].finish();
  await saved(m);
}

beforeEach(async () => {
  calls = [];
  db = new KaeriuchiDB(`test-${crypto.randomUUID()}`);
  setDBForTesting(db);
  await devSignIn("parent@example.com");
  childId = (
    await createChild({
      nickname: "きつね",
      grade: "e5",
      avatar: { face: 0, color: 0, accessory: 0 },
    })
  ).id;
  sheetId = (await createSheet(childId, "math")).id;
});

afterEach(async () => {
  await db.delete();
  setDBForTesting(undefined);
});

describe("問題を裏で作っておく", () => {
  it("作ってあれば、AI を呼ばずに渡す。端末の中だけに置き、同期しない", async () => {
    const m = await add();
    const before = (await pendingOutbox()).length;
    await prepared(m);
    expect(await pendingOutbox()).toHaveLength(before);
    const b = battle(m);
    await b.done;
    expect(b.got).toEqual(["a", "b", "c"]);
    expect(calls).toHaveLength(1);
  });

  it("1匹ずつ順番に作る。順番待ちのミスモンと戦うときは、待たずに作る", async () => {
    const [m1, m2] = [await add(), await add()];
    mod.prepareProblems([m1, m2]);
    await until(1);
    const b = battle(m2);
    await until(2);
    await calls[1].send("x");
    calls[1].finish();
    await b.done;
    expect(b.got).toEqual(["x"]);
    // m2 は作り終えたので、裏ではもう作らない
    calls[0].finish();
    await new Promise((r) => setTimeout(r, 20));
    expect(calls).toHaveLength(2);
  });

  it("作っている途中で始めたら、できた分から順番どおりに、重ねずに渡す", async () => {
    const m = await add();
    mod.prepareProblems([m]);
    await until(1);
    await calls[0].send("a");
    const b = battle(m);
    await vi.waitFor(() => expect(b.got).toEqual(["a"]));
    await calls[0].send("b");
    await calls[0].send("c");
    calls[0].finish();
    await b.done;
    expect(b.got).toEqual(["a", "b", "c"]);
    expect(calls).toHaveLength(1);
  });

  it("途中でバトルをやめても、裏では作り続けて残す", async () => {
    const m = await add();
    mod.prepareProblems([m]);
    await until(1);
    const b = battle(m);
    b.ctrl.abort();
    await expect(b.done).rejects.toMatchObject({ name: "AbortError" });
    await calls[0].send("a");
    await calls[0].send("b");
    calls[0].finish();
    await saved(m);
    expect(b.got).toEqual([]);
  });

  it("1問もできずに終わったら、バトルのときに作る。2問に足りない分は残さない", async () => {
    const m = await add();
    mod.prepareProblems([m]);
    await until(1);
    const b = battle(m);
    calls[0].fail(new ApiError("timeout", "x"));
    await until(2);
    await calls[1].send("y");
    calls[1].finish();
    await b.done;
    expect(b.got).toEqual(["y"]);

    const m2 = await add();
    mod.prepareProblems([m2]);
    await until(3);
    await calls[2].send("a");
    calls[2].finish();
    await new Promise((r) => setTimeout(r, 20));
    expect(await db.prepared.count()).toBe(0);
  });

  it("今日の回数を使い切ったら、残りは作らない", async () => {
    mod.prepareProblems([await add(), await add()]);
    await until(1);
    calls[0].fail(new ApiError("rate_limited", "x"));
    await new Promise((r) => setTimeout(r, 20));
    expect(calls).toHaveLength(1);
  });

  it("タイプを選び直したら、前の分をやめて作り直す", async () => {
    const m = await add();
    mod.prepareProblems([m]);
    await until(1);
    await calls[0].send("old1");
    await calls[0].send("old2");
    const m2 = await changeMistakeType(m.id, "math.other");
    await mod.prepareAgain(m.id);
    await until(2);
    expect(calls[0].signal?.aborted).toBe(true);
    expect(calls[1].input.analysis).toMatchObject({
      mistakeTypeId: "math.other",
    });
    await calls[1].send("new1");
    await calls[1].send("new2");
    calls[1].finish();
    await saved(m2);
    const b = battle(m2);
    await b.done;
    expect(b.got).toEqual(["new1", "new2"]);
  });

  it("一度戦ったミスモンと再来では使わず、新しく作る", async () => {
    const m = await add();
    await prepared(m);
    const b = battle({ ...m, usedPrompts: ["a"] });
    await until(2);
    calls[1].finish();
    await b.done;
    const r = battle(m, "revisit");
    await until(3);
    calls[2].finish();
    await r.done;
    expect([...b.got, ...r.got]).toEqual([]);
    await mod.forgetPrepared(m.id);
    expect(await db.prepared.count()).toBe(0);
  });

  it("子どもや端末のデータを消したら一緒に消え、作っている途中の分も残さない", async () => {
    const m = await add();
    await prepared(m);
    const m2 = await add();
    mod.prepareProblems([m2]);
    await until(2);
    await deleteChild(childId);
    expect(await db.prepared.count()).toBe(0);
    await calls[1].send("a");
    await calls[1].send("b");
    calls[1].finish();
    await new Promise((r) => setTimeout(r, 20));
    expect(await db.prepared.count()).toBe(0);

    await db.prepared.put({
      mistakeId: "x",
      childId: "c",
      mistakeTypeId: "t",
      problems: [],
    });
    await deleteAllLocalData();
    expect(await db.prepared.count()).toBe(0);
  });
});
