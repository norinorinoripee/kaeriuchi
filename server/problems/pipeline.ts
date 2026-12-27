import { gradeNumber, parseNumber } from "@/domain/battle/grading";
import {
  normalizeText,
  normalizeWords,
} from "@/domain/battle/grading/normalize";
import { ratToString } from "@/domain/math/rational";
import { generatePrompt, solvePrompt } from "@/server/ai/prompts";
import type {
  AIProvider,
  CallContext,
  GenerateInput,
  Usage,
  WrittenIn,
} from "@/server/ai/provider";
import { cleanRuby } from "@/server/ai/ruby";
import type {
  MistakeAnalysis,
  ProblemDraft,
  ProblemRole,
} from "@/server/ai/schemas";
import type { Grade } from "@/shared/constants";
import type { GenerateLine, VerifiedProblem } from "@/shared/problem";
import { checkSafety, visibleText } from "./safety";
import { evaluateProblem } from "./verify/arith";

/**
 * 問題の生成と検証（U4、business-logic-model.md §4、BR-45-2・3）。
 * 生成 → 安全のチェック → 検証（検算・検証役の AI） → 通った問題だけを1問ずつ返す。検証していない問題は、絶対に返さない。
 *
 * 1問ずつ別々に、同時に作る。落ちたら、ほかの問題を待たずにすぐ作り直す
 * （1回に5〜13秒かかり、全部そろうのを待ってから作り直すと時間切れになるため・Issue 42）。
 * 初めから予備を1問多く作り、必要な数がそろったら残りは止める。
 */

export const ROLES: Record<"first" | "revisit", ProblemRole[]> = {
  first: ["same-type", "focus", "stretch"],
  revisit: ["same-type", "stretch"],
};

export { MIN_BATTLE_PROBLEMS as MIN_PROBLEMS } from "@/shared/problem";

export type RejectReason =
  | "invalid_shape"
  | "duplicate"
  | "garbled"
  | "underspecified"
  | "blocked_word"
  | "pii"
  | "inappropriate"
  | "arith_mismatch"
  | "solver_mismatch"
  | "solver_error";

export interface PipelineInput {
  analysis: MistakeAnalysis;
  grade: Grade;
  mode: "first" | "revisit";
  avoid: string[];
}

export interface PipelineHooks {
  /** AI を呼ぶたびに、使用量を知らせる（記録と費用の計算に使う） */
  onUsage?: (role: "generate" | "verify", usage: Usage) => void;
  /** 落とした問題の理由（中身は渡さない） */
  onReject?: (reason: RejectReason) => void;
  /** 生成の呼び出しが失敗したとき、エラーの種類の名前 */
  onFail?: (name: string) => void;
}

/** 生成から検証まで、全部での時間切れ（U45-PERF-4） */
export const GENERATE_TIMEOUT_MS = 45_000;

/** 予備に作る数 */
const SPARES = 1;
/** 1問あたり、作ってよい回数の平均（3問なら9回まで。費用の上限） */
const CALLS_PER_PROBLEM = 3;
/** 呼び出しがこの回数失敗したら、もう作り直さない（権限がない・混み合っている など） */
const MAX_FAILURES = 4;

/** 問題の形の中で、矛盾がないか（AI に聞かずに確かめられること） */
function shapeOk(p: ProblemDraft): boolean {
  if (!p.answer.trim()) return false;
  const f = p.format;
  switch (f.kind) {
    case "choice": {
      const opts = f.options.map(normalizeText);
      return (
        new Set(opts).size === opts.length &&
        opts.filter((o) => o === normalizeText(p.answer)).length === 1
      );
    }
    case "ordering": {
      const sorted = (xs: string[]) =>
        xs
          .map((x) => x.toLowerCase())
          .sort()
          .join(" ");
      const words = normalizeWords(p.answer).split(" ");
      return sorted(f.tokens.map(normalizeWords)) === sorted(words);
    }
    case "numeric":
      // 作った側の答えが、自分の条件（約分して など）を満たしているか
      return gradeNumber(p.answer, p.answer, f);
    default:
      return true;
  }
}

/**
 * 答えが1つに決まらない、よくある形か（検証役も同じ答えを思いつくと、通ってしまうため）。
 * - 「次のうちどれ」と聞いているのに、選択肢がない
 * - 英語の動詞・複数形の穴うめに、元の形の手がかりがない
 */
function underspecified(p: ProblemDraft, mistakeTypeId: string): boolean {
  if (p.format.kind === "choice" || p.format.kind === "ordering") return false;
  const text = p.prompt.normalize("NFKC");
  if (/(次|下|以下)の(うち|中)/.test(text)) return true;
  return (
    /^english\.(verb|plural|progressive)\./.test(mistakeTypeId) &&
    /\(\s*\)/.test(text) &&
    !/\([^)]*[a-z][^)]*\)/i.test(text)
  );
}

/** 同じ問題かを比べるための形（空白・かぎかっこ・文末の記号の違いは無視する） */
const promptKey = (s: string) => normalizeText(s.replace(/[「」『』"“”]/g, ""));

/**
 * 同じ問題とみなす目印。文の言い回しが違っても、次のどれかが同じなら同じ問題とする。
 * - 問題文（かっこの中の手がかりは除く）と答え
 * - 出てくる数の並び（2つ以上）と答え（例：「240km を時速 60km」）
 * - 国語の短い答え（例：どちらも「動物」の読み）
 */
function sameProblemKeys(
  subject: MistakeAnalysis["subject"],
  prompt: string,
  answer: string,
): string[] {
  const text = prompt.normalize("NFKC");
  const a = normalizeText(answer);
  const keys = [
    promptKey(text),
    `${promptKey(text.replace(/\([^)]*\)/g, ""))}→${a}`,
  ];
  const numbers = text.match(/\d+(\.\d+)?/g) ?? [];
  if (subject === "math" && numbers.length >= 2)
    keys.push(`${numbers.join(",")}→${a}`);
  if (subject === "japanese") keys.push(`→${a}`);
  return keys;
}

/** 日本語の文字の表（Shift_JIS）にある漢字。中国語の簡体字や、文字化けを見分ける */
const JAPANESE_HAN = (() => {
  const decoder = new TextDecoder("shift_jis");
  const set = new Set<string>();
  for (let hi = 0x81; hi <= 0xfc; hi++)
    for (let lo = 0x40; lo <= 0xfc; lo++)
      for (const c of decoder.decode(new Uint8Array([hi, lo]))) set.add(c);
  return set;
})();
const isGarbled = (s: string) =>
  s.includes("\uFFFD") ||
  (s.match(/\p{Script=Han}/gu) ?? []).some((c) => !JAPANESE_HAN.has(c));

const REMAINDER = /(\d+)\s*(?:あまり|余り|…|\.{3})\s*(\d+)/;

/**
 * 正しいのに形だけで落ちてしまう数の答えを、アプリの形に直す（値は変えない。正しいかは、このあと検証する）。
 * - 「x = 6」→「6」
 * - 「7あまり2」→ 短い文の答えにする（1つの数では表せないため）
 * - 「4時間」→「4」と、単位「時間」
 */
function tidyNumeric(p: ProblemDraft): ProblemDraft {
  if (p.format.kind !== "numeric") return p;
  const answer = bareNumber(p.answer).trim();
  const rem = REMAINDER.exec(answer);
  if (rem && rem[0] === answer) {
    const [, q, r] = rem;
    return {
      ...p,
      answer: `${q}あまり${r}`,
      format: {
        kind: "text",
        acceptable: [`${q}あまり${r}`, `${q}余り${r}`, `${q}…${r}`],
      },
    };
  }
  if (parseNumber(answer, p.format.unit)) return { ...p, answer };
  const [value, unit] = splitUnit(answer);
  if (!unit || unit.length > 20 || !parseNumber(value)) return { ...p, answer };
  return { ...p, answer: value, format: { ...p.format, unit } };
}

/** 単位とみなすもの。「5x」「9π」の文字や「3以上」は、答えの一部なので分けない */
const UNIT =
  /^(?:[mck]?m[23]?|[mk]?g|t|[mdk]?l|ha|%|°c?|km\/h|m\/s|(?!.*(?:以上|以下|未満|より|あま|余|の))[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}ー]+)$/iu;

/** 後ろに付いた単位を分ける（「4 時間」→「4」「時間」）。単位がなければ、そのまま返す */
function splitUnit(s: string): [string, string] {
  const m = /^(-?\d+(?:\.\d+|\/\d+)?(?:(?:と|\s+)\d+\/\d+)?)\s*(\D.*)$/u.exec(
    s,
  );
  if (!m || !UNIT.test(m[2])) return [s, ""];
  return [m[1], m[2].replace(/m2$/, "m²").replace(/m3$/, "m³")];
}

/** 検証役に伝える、短い文の答えの文字の種類（答えそのものは渡さない） */
function writtenIn(p: ProblemDraft): WrittenIn | undefined {
  if (p.format.kind !== "text") return undefined;
  const s = p.answer.normalize("NFKC").trim();
  if (/^[\u3041-\u3096ー\s]+$/.test(s)) return "hiragana";
  if (/\p{Script=Han}/u.test(s)) return "kanji";
  if (/^[a-z][a-z' -]*$/i.test(s)) return "english";
  return undefined;
}

/** あまりの書き方（「7…2」「7余り2」）をそろえる */
const sameRemainder = (s: string) =>
  normalizeText(s.normalize("NFKC").replace(REMAINDER, "$1あまり$2"));

/** 「x = 6」の「x =」を外す（方程式の答えは数だけで比べる） */
const bareNumber = (s: string) =>
  s.normalize("NFKC").replace(/^\s*[a-z]\s*=\s*/i, "");

/** 数の答えが同じか。作った側が単位を書いていないときだけ、検証役が付けた単位を外して比べる */
function numericSame(solved: string, answer: string, unit?: string): boolean {
  if (gradeNumber(solved, answer, { unit })) return true;
  return !unit && gradeNumber(splitUnit(solved)[0], answer);
}

/** 検証役の答えが、作った側の答えと同じか */
function sameAnswer(p: ProblemDraft, solved: string): boolean {
  if (!solved.trim()) return false;
  const f = p.format;
  switch (f.kind) {
    case "numeric":
      return numericSame(bareNumber(solved).trim(), p.answer, f.unit);
    case "choice":
      return (
        f.options.some((o) => normalizeText(o) === normalizeText(solved)) &&
        normalizeText(solved) === normalizeText(p.answer)
      );
    case "ordering":
      return normalizeWords(solved) === normalizeWords(p.answer);
    case "text":
      // 別の書き方の一覧（acceptable）とだけ合うときは、画面に出す答えのほうが
      // 間違っていることがあるため、通さない
      return sameRemainder(solved) === sameRemainder(p.answer);
    case "self-check":
      return normalizeText(solved) === normalizeText(p.answer);
  }
}

export async function* runPipeline(
  provider: AIProvider,
  input: PipelineInput,
  ctx: CallContext,
  hooks: PipelineHooks = {},
): AsyncGenerator<GenerateLine> {
  const roles = ROLES[input.mode];
  const seen = [...input.avoid];
  // 元の問題・前に出した問題・この回で作った問題と、同じものは出さない
  const { subject, question, correctAnswer } = input.analysis;
  const used = new Set([
    ...sameProblemKeys(subject, question, correctAnswer),
    ...input.avoid.map(promptKey),
  ]);
  const missing = [...roles];
  let verified = 0;
  let rejected = 0;
  let regenerated = false;
  let lastError: unknown;
  const reject = (reason: RejectReason) => {
    rejected++;
    hooks.onReject?.(reason);
  };
  const aborted = () => ctx.signal?.aborted === true;
  // 時間切れか、必要な数がそろったら、動いている呼び出しをすべて止める
  const enough = new AbortController();
  const signal = ctx.signal
    ? AbortSignal.any([ctx.signal, enough.signal])
    : enough.signal;
  const callCtx: CallContext = { ...ctx, signal };

  async function verify(
    raw: ProblemDraft,
    model: string,
    regenerations: number,
  ): Promise<VerifiedProblem | null> {
    // ふりがなは、合わないものを先に捨てる（読みも安全のチェックに入れる・BR-6-7）
    const draft = cleanRuby(raw);
    if (!shapeOk(draft)) {
      reject("invalid_shape");
      return null;
    }
    const issue = checkSafety(draft);
    if (issue) {
      reject(issue);
      return null;
    }
    // 計算の式なら、計算器で確かめる（U45-Q-3）
    const computed =
      draft.format.kind === "numeric" ? evaluateProblem(draft.prompt) : null;
    if (
      computed &&
      draft.format.kind === "numeric" &&
      !gradeNumber(draft.answer, ratToString(computed), draft.format)
    ) {
      reject("arith_mismatch");
      return null;
    }
    // 検証役の AI：作った答えを見せずに解かせ、子ども向けとして適切かも答えさせる（U45-SAFE-1）。
    // 計算器で確かめた問題でも、ヒントと解説の文があるので、適切かどうかは必ず聞く
    const { answer: _a, explanation: _e, ruby: _r, ...shown } = draft;
    let solved: Awaited<ReturnType<AIProvider["solve"]>>;
    try {
      solved = await provider.solve(
        { problem: shown, grade: input.grade, writtenIn: writtenIn(draft) },
        callCtx,
      );
    } catch (e) {
      if (signal.aborted) throw e;
      reject("solver_error");
      return null;
    }
    hooks.onUsage?.("verify", solved.usage);
    if (!solved.value.appropriate) {
      reject("inappropriate");
      return null;
    }
    if (!computed && !sameAnswer(draft, solved.value.answer)) {
      reject("solver_mismatch");
      return null;
    }
    return {
      ...draft,
      verification: {
        method: computed ? "arith" : "solver",
        regenerations,
        promptVersion: generatePrompt.id,
        verifierPromptVersion: solvePrompt.id,
        provider: provider.name,
        model,
        verifierModel: solved.usage.model,
      },
    };
  }

  /** 1問だけ作って、確かめる。だめなら null */
  async function makeOne(
    role: ProblemRole,
    pick: number | undefined,
    regenerations: number,
  ): Promise<VerifiedProblem | null> {
    const request: GenerateInput = {
      analysis: input.analysis,
      grade: input.grade,
      roles: [role],
      mode: input.mode,
      avoid: [...seen],
      ...(pick ? { pick } : {}),
    };
    for await (const { value: made, usage } of provider.generateCounterProblems(
      request,
      callCtx,
    )) {
      hooks.onUsage?.("generate", usage);
      const value = tidyNumeric(made);
      seen.push(value.prompt);
      if (isGarbled(visibleText(value))) {
        reject("garbled");
        return null;
      }
      if (underspecified(value, input.analysis.mistakeTypeId)) {
        reject("underspecified");
        return null;
      }
      const keys = sameProblemKeys(subject, value.prompt, value.answer);
      if (keys.some((k) => used.has(k))) {
        reject("duplicate");
        return null;
      }
      for (const k of keys) used.add(k);
      return verify(value, usage.model, regenerations);
    }
    return null;
  }

  type Attempt = { id: number; role: ProblemRole; regenerations: number };
  type Outcome = Attempt & { problem?: VerifiedProblem; error?: unknown };
  const running = new Map<number, Promise<Outcome>>();
  const maxCalls = roles.length * CALLS_PER_PROBLEM;
  let calls = 0;
  let failures = 0;
  const start = (role: ProblemRole, regenerations: number) => {
    const id = calls++;
    // 初めの3つは役割ごとの決まった題材。予備と作り直しは、4〜6番目の題材を順に使う
    const pick = id < roles.length ? undefined : 4 + ((id - roles.length) % 3);
    const attempt: Attempt = { id, role, regenerations };
    running.set(
      id,
      makeOne(role, pick, regenerations).then(
        (problem) => ({ ...attempt, problem: problem ?? undefined }),
        (error: unknown) => ({ ...attempt, error }),
      ),
    );
  };
  // AI の側がすぐに止まらなくても、時間切れになったら待たずに終える
  const stopped = new Promise<undefined>((resolve) => {
    if (aborted()) resolve(undefined);
    ctx.signal?.addEventListener("abort", () => resolve(undefined), {
      once: true,
    });
  });

  try {
    for (const role of roles) start(role, 0);
    for (let i = 0; i < SPARES; i++) start(roles[i], 0);
    while (missing.length > 0 && running.size > 0) {
      const r = await Promise.race([...running.values(), stopped]);
      if (!r) break;
      running.delete(r.id);
      if (r.problem) {
        verified++;
        // 予備が通ったときは、まだ足りない役割の代わりにする
        const i = missing.indexOf(r.role);
        missing.splice(i >= 0 ? i : missing.length - 1, 1);
        yield { problem: r.problem };
        continue;
      }
      if (aborted()) break;
      if (r.error) {
        failures++;
        lastError = r.error;
        hooks.onFail?.((r.error as { name?: string }).name ?? "Error");
      }
      if (calls < maxCalls && failures < MAX_FAILURES) {
        regenerated = true;
        start(
          missing.includes(r.role) ? r.role : missing[0],
          r.regenerations + 1,
        );
      }
    }
  } finally {
    enough.abort();
  }
  // 必要な数がそろったあとの時間切れは、数えない
  const timedOut = aborted() && missing.length > 0;

  // 1問も作れず、AI の呼び出しが失敗していたなら、そのエラーを伝える
  if (verified === 0 && lastError && !timedOut) throw lastError;

  yield {
    done: true,
    meta: {
      requestId: ctx.requestId,
      verified,
      rejected,
      regenerated,
      timedOut,
    },
  };
}
