import type { Mistake } from "@/shared/battle";
import type { Grade } from "@/shared/constants";
import { MIN_BATTLE_PROBLEMS, type VerifiedProblem } from "@/shared/problem";
import { getMistake } from "../store/battle-repo";
import { getDB } from "../store/db";
import { ApiError, generate } from "./api";

/**
 * 初めてのバトルの問題を、登録したあとすぐ裏で作っておく（Issue 42）。
 * - 1匹ずつ順番に作る（一度にたくさん頼んで AI が混み合い、ほかの処理を待たせないように）
 * - できた問題は端末の中だけに置く（同期しない）。うまくいかなければ何もせず、バトルのときに作る
 * - 作っている途中でバトルを始めたら、できた分から渡し、残りも届いた順に渡す
 */

type OnProblem = (p: VerifiedProblem) => void | Promise<void>;

interface Job {
  mistake: Mistake;
  problems: VerifiedProblem[];
  listeners: Set<OnProblem>;
  ctrl: AbortController;
  finished: Promise<void>;
}

let queue: Mistake[] = [];
let current: Job | undefined;

/** 問題を作ってもらう（1問ずつ届く） */
function request(
  mistake: Mistake,
  grade: Grade,
  mode: "first" | "revisit",
  onProblem: OnProblem,
  signal: AbortSignal,
) {
  return generate(
    {
      analysis: {
        subject: mistake.subject,
        unit: mistake.unit,
        question: mistake.question,
        childAnswer: mistake.childAnswer,
        correctAnswer: mistake.correctAnswer,
        mistakeTypeId: mistake.mistakeTypeId,
        explanation: mistake.explanation,
        confidence: { question: 1, childAnswer: 1, correctAnswer: 1 },
        piiDetected: false,
        gradingMarksFound: false,
      },
      grade,
      mode,
      avoid: mistake.usedPrompts,
    },
    onProblem,
    signal,
  );
}

/** 登録したミスモンの問題を、裏で作り始める。待たない */
export function prepareProblems(mistakes: Mistake[]): void {
  for (const m of mistakes) {
    // タイプを選び直したときは、前のタイプで作っている分をやめる
    queue = queue.filter((x) => x.id !== m.id);
    if (current?.mistake.id === m.id) current.ctrl.abort();
    queue.push(m);
  }
  void pump();
}

async function pump(): Promise<void> {
  if (current) return;
  const mistake = queue.shift();
  if (!mistake) return;
  const job: Job = {
    mistake,
    problems: [],
    listeners: new Set(),
    ctrl: new AbortController(),
    finished: Promise.resolve(),
  };
  current = job;
  job.finished = run(job);
  try {
    await job.finished;
  } catch (e) {
    // 今日の回数を使い切った・つながっていないときは、残りも作れない
    if (
      e instanceof ApiError &&
      (e.code === "rate_limited" || e.code === "offline")
    )
      queue = [];
  }
  current = undefined;
  void pump();
}

async function run(job: Job): Promise<void> {
  const { mistake } = job;
  await request(
    mistake,
    mistake.grade,
    "first",
    (p) => {
      job.problems.push(p);
      for (const f of job.listeners) f(p);
    },
    job.ctrl.signal,
  );
  if (job.ctrl.signal.aborted || job.problems.length < MIN_BATTLE_PROBLEMS)
    return;
  const db = getDB();
  await db.transaction("rw", db.mistakes, db.prepared, async () => {
    // 作っている間に、消した・タイプを変えたミスモンの分は残さない
    const now = await db.mistakes.get(mistake.id);
    if (now?.mistakeTypeId !== mistake.mistakeTypeId) return;
    await db.prepared.put({
      mistakeId: mistake.id,
      childId: mistake.childId,
      mistakeTypeId: mistake.mistakeTypeId,
      problems: job.problems,
    });
  });
}

/**
 * バトルの問題を受け取る。作ってあればそれを、作っている途中ならできた分から渡す。
 * どちらもなければ、いま作る。
 */
export async function battleProblems(
  input: { mistake: Mistake; grade: Grade; mode: "first" | "revisit" },
  onProblem: OnProblem,
  signal: AbortSignal,
): Promise<void> {
  const { mistake, grade, mode } = input;
  // 一度戦ったあとは、前と違う問題を作る（BR-45-3）
  if (mode === "first" && mistake.usedPrompts.length === 0) {
    queue = queue.filter((x) => x.id !== mistake.id);
    if (await fromJob(mistake, onProblem, signal)) return;
    const saved = await getDB().prepared.get(mistake.id);
    if (saved?.mistakeTypeId === mistake.mistakeTypeId) {
      for (const p of saved.problems) await onProblem(p);
      return;
    }
  }
  await request(mistake, grade, mode, onProblem, signal);
}

/** 作っている途中なら、終わるまで受け取る。1問も届かずに終わったら false（いま作り直す） */
async function fromJob(
  mistake: Mistake,
  onProblem: OnProblem,
  signal: AbortSignal,
): Promise<boolean> {
  const job = current;
  if (
    job?.mistake.id !== mistake.id ||
    job.mistake.mistakeTypeId !== mistake.mistakeTypeId ||
    job.ctrl.signal.aborted
  )
    return false;
  // 届いた順に渡す（先にできていた分を渡し終えてから、次を渡す）
  let chain = Promise.resolve();
  const pass: OnProblem = (p) => {
    chain = chain.then(() => (signal.aborted ? undefined : onProblem(p)));
  };
  for (const p of job.problems) pass(p);
  job.listeners.add(pass);
  await Promise.race([job.finished.catch(() => {}), aborted(signal)]);
  job.listeners.delete(pass);
  await chain;
  signal.throwIfAborted();
  return job.problems.length > 0;
}

const aborted = (signal: AbortSignal) =>
  new Promise<void>((resolve) => {
    if (signal.aborted) resolve();
    else signal.addEventListener("abort", () => resolve(), { once: true });
  });

/** 戦い終えたら、作っておいた問題を消す */
export async function forgetPrepared(mistakeId: string): Promise<void> {
  await getDB().prepared.delete(mistakeId);
}

/** タイプを選び直したミスモンの問題を作り直す */
export async function prepareAgain(mistakeId: string): Promise<void> {
  await forgetPrepared(mistakeId);
  const m = await getMistake(mistakeId);
  if (m && m.usedPrompts.length === 0) prepareProblems([m]);
}
