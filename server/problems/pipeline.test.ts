import { afterEach, describe, expect, it, vi } from "vitest";
import { solvePrompt } from "@/server/ai/prompts";
import type { AIProvider, GenerateInput } from "@/server/ai/provider";
import { createMockProvider } from "@/server/ai/providers/mock/index";
import type { MistakeAnalysis, ProblemDraft } from "@/server/ai/schemas";
import type { GenerateLine } from "@/shared/problem";
import {
  GENERATE_TIMEOUT_MS,
  type PipelineInput,
  type RejectReason,
  runPipeline,
} from "./pipeline";

const analysis: MistakeAnalysis = {
  subject: "math",
  unit: "分数のたし算",
  question: "1/2 + 1/3 = ?",
  childAnswer: "2/5",
  correctAnswer: "5/6",
  mistakeTypeId: "math.fraction.add-denominators",
  explanation: "分母どうしも足している",
  confidence: { question: 1, childAnswer: 1, correctAnswer: 1 },
  piiDetected: false,
  gradingMarksFound: false,
};

const input: PipelineInput = {
  analysis,
  grade: "e5",
  mode: "first",
  avoid: [],
};

const usage = { model: "fake", inputTokens: 1, outputTokens: 1, retries: 0 };

const p = (over: Partial<ProblemDraft>): ProblemDraft => ({
  role: "same-type",
  prompt: "1/3 + 1/4 = ?",
  format: { kind: "numeric" },
  answer: "7/12",
  hints: ["分母をそろえよう"],
  explanation: "4/12 + 3/12",
  ...over,
});

/**
 * 呼ばれるたびに、決めた問題を返す偽物の AI。
 * 1回の呼び出しで1問。rounds を1列に並べ、呼ばれた順に返す（なくなったら何も返さない）。solve は answers の答えを返す（なければ作った答え）。
 */
function fake(opts: {
  rounds: ProblemDraft[][];
  answers?: Record<string, string>;
  inappropriate?: string[];
  solveThrows?: boolean;
  generateThrows?: unknown;
}): AIProvider & { requests: GenerateInput[] } {
  const requests: GenerateInput[] = [];
  const queue = opts.rounds.flat();
  const base = createMockProvider();
  const answerOf = new Map(
    opts.rounds.flat().map((q) => [q.prompt, q.answer] as const),
  );
  return {
    ...base,
    requests,
    async *generateCounterProblems(req) {
      requests.push(req);
      if (opts.generateThrows) throw opts.generateThrows;
      const q = queue.shift();
      if (q) yield { value: q, usage };
    },
    async solve({ problem }) {
      if (opts.solveThrows) throw new Error("boom");
      return {
        value: {
          answer:
            opts.answers?.[problem.prompt] ??
            answerOf.get(problem.prompt) ??
            "",
          appropriate: !opts.inappropriate?.includes(problem.prompt),
        },
        usage: { ...usage, model: "fake-verifier" },
      };
    },
  };
}

async function run(
  provider: AIProvider,
  i: PipelineInput = input,
  signal?: AbortSignal,
) {
  const lines: GenerateLine[] = [];
  const reasons: RejectReason[] = [];
  for await (const line of runPipeline(
    provider,
    i,
    { requestId: "r", signal },
    { onReject: (r) => reasons.push(r) },
  ))
    lines.push(line);
  const problems = lines.flatMap((l) => ("problem" in l ? [l.problem] : []));
  const done = lines.find((l) => "done" in l);
  return {
    problems,
    reasons,
    meta: done && "done" in done ? done.meta : undefined,
  };
}

const choice = p({
  role: "focus",
  prompt: "1/2 と 1/3 を通分すると、分母は？",
  format: { kind: "choice", options: ["5", "6", "8"] },
  answer: "6",
});
const stretch = p({ role: "stretch", prompt: "2/3 + 1/6 = ?", answer: "5/6" });

describe("問題の生成と検証（BR-45-2）", () => {
  it("偽物の AI で、初回は3問、すべて検証の記録つき", async () => {
    const { problems, meta } = await run(createMockProvider());
    expect(problems.map((q) => q.role)).toEqual([
      "same-type",
      "focus",
      "stretch",
    ]);
    expect(problems.map((q) => q.verification.method)).toEqual([
      "arith",
      "solver",
      "arith",
    ]);
    expect(problems[0].verification).toMatchObject({
      regenerations: 0,
      promptVersion: "generate@6",
      verifierPromptVersion: "solve@5",
      provider: "mock",
      model: "mock-generate",
      verifierModel: "mock-verify",
    });
    expect(meta).toMatchObject({
      verified: 3,
      rejected: 0,
      regenerated: false,
    });
  });

  it("再来は2問で、前の問題を避ける", async () => {
    const { problems } = await run(createMockProvider(), {
      ...input,
      mode: "revisit",
      avoid: ["1/5 + 1/2 = ?", "2/3 + 1/6 = ?"],
    });
    expect(problems.map((q) => q.prompt)).toEqual([
      "1/3 + 1/4 = ?",
      "1/4 + 1/6 = ?",
    ]);
  });

  it("検算が合わない問題は出さず、足りない役割だけを作り直す", async () => {
    const wrong = p({ answer: "2/7" });
    const f = fake({
      rounds: [
        [wrong, choice, stretch],
        [p({ prompt: "1/5 + 1/2 = ?", answer: "7/10" })],
      ],
    });
    const { problems, reasons, meta } = await run(f);
    expect(reasons).toEqual(["arith_mismatch"]);
    expect(problems.map((q) => q.prompt)).toEqual([
      "1/2 と 1/3 を通分すると、分母は？",
      "2/3 + 1/6 = ?",
      "1/5 + 1/2 = ?",
    ]);
    // 予備が通ったので、落ちた分をその場で埋められる
    expect(problems[2].verification.regenerations).toBe(0);
    // 落ちた役割は、ほかを待たずに、題材を変えて作り直し始める
    expect(f.requests).toHaveLength(5);
    expect(f.requests[4]).toMatchObject({ roles: ["same-type"], pick: 5 });
    // 作り直しのときは、前に作った問題を避ける
    expect(f.requests[4].avoid).toContain("1/3 + 1/4 = ?");
    expect(meta).toMatchObject({ verified: 3, rejected: 1, regenerated: true });
  });

  it("元の問題・前に出した問題・同じ回の問題と同じものは出さず、作り直す", async () => {
    const f = fake({
      rounds: [
        [
          p({ prompt: "1/2+1/3=？", answer: "5/6" }), // 元の問題と同じ
          choice,
          { ...choice, role: "stretch", prompt: `「${choice.prompt}」` },
        ],
        [p({ prompt: "1/5 + 1/2 = ?", answer: "7/10" }), stretch],
      ],
    });
    const { problems, reasons } = await run(f, {
      ...input,
      avoid: ["2/3 + 1/6 = ?"],
    });
    expect(reasons).toEqual(["duplicate", "duplicate", "duplicate"]);
    expect(problems.map((q) => q.prompt)).toEqual([
      choice.prompt,
      "1/5 + 1/2 = ?",
    ]);
  });

  it("言い回しだけ違う問題も、同じ問題として落とす", async () => {
    const a = p({
      prompt: "240km を時速 60km で走ると何時間？",
      answer: "4",
    });
    const f = fake({
      rounds: [
        [a, { ...a, role: "focus", prompt: "240kmを、時速60kmで進むと？" }],
        [],
      ],
    });
    expect((await run(f)).reasons).toEqual(["duplicate"]);

    const yomi = (prompt: string, answer: string) =>
      p({ prompt, answer, format: { kind: "text", acceptable: [answer] } });
    const g = fake({
      rounds: [
        [
          yomi("「動物」の読みは？", "どうぶつ"),
          yomi("次の読みを書こう。動物", "どうぶつ"),
          yomi("「草」の読みは？", "くさ"),
        ],
        [],
      ],
    });
    const { problems, reasons } = await run(g, {
      ...input,
      analysis: { ...analysis, subject: "japanese", correctAnswer: "くさ" },
    });
    expect(problems).toHaveLength(1);
    expect(reasons).toEqual(["duplicate", "duplicate"]);
  });

  it("答えが1つに決まらない形の問題は出さない", async () => {
    const text = (prompt: string) =>
      p({
        prompt,
        answer: "reads",
        format: { kind: "text", acceptable: ["reads"] },
      });
    const f = fake({
      rounds: [
        [
          text("She (　) a book every evening."),
          text("関係のある器官は次のうちどれですか。"),
          text("She (　) a book on Sundays. (read)"),
        ],
        [],
      ],
    });
    const { problems, reasons } = await run(f, {
      ...input,
      analysis: {
        ...analysis,
        subject: "english",
        mistakeTypeId: "english.verb.third-person-s",
      },
    });
    expect(problems.map((q) => q.prompt)).toEqual([
      "She (　) a book on Sundays. (read)",
    ]);
    expect(reasons).toEqual(["underspecified", "underspecified"]);
  });

  it("簡体字や文字化けのある問題は出さない", async () => {
    const f = fake({
      rounds: [
        [
          p({ explanation: "最简分数で答える" }),
          p({ role: "focus", prompt: "〨らんを正しい形に" }),
          stretch,
        ],
        [],
      ],
    });
    const { problems, reasons } = await run(f);
    expect(problems).toHaveLength(1);
    expect(reasons).toEqual(["garbled", "garbled"]);
  });

  it("方程式の答えは「x = 6」でも数だけにして比べる", async () => {
    const f = fake({
      rounds: [
        [
          p({ prompt: "3x - 4 = x + 8 を解こう", answer: "x = 6" }),
          choice,
          stretch,
        ],
      ],
      answers: { "3x - 4 = x + 8 を解こう": "ｘ＝６" },
    });
    const { problems } = await run(f);
    expect(problems[0].answer).toBe("6");
    expect(problems).toHaveLength(3);
  });

  it("画面に出す答えが間違っていれば、別の書き方の一覧に正解があっても出さない", async () => {
    const f = fake({
      rounds: [
        [
          p({
            prompt: "「果物」の読みは？",
            format: { kind: "text", acceptable: ["かもの", "くだもの"] },
            answer: "かもの",
          }),
        ],
        [],
      ],
      answers: { "「果物」の読みは？": "くだもの" },
    });
    expect((await run(f)).reasons).toEqual(["solver_mismatch"]);
  });

  it("作り直しても足りなければ、通った数で終える（2問なら戦える）", async () => {
    const f = fake({
      rounds: [[p({ answer: "1" }), choice, stretch], [p({ answer: "2" })]],
    });
    const { problems, meta } = await run(f);
    expect(problems).toHaveLength(2);
    // 作る回数には上限がある（3問なら9回・費用の上限）
    expect(f.requests).toHaveLength(9);
    expect(meta).toMatchObject({ verified: 2, rejected: 2 });
  });

  it("検証役の答えが違う問題は出さない。選択肢に正解が1つだけかも確かめる", async () => {
    const twoCorrect = p({
      role: "focus",
      prompt: "どれ？",
      format: { kind: "choice", options: ["6", "６", "8"] },
      answer: "6",
    });
    const f = fake({
      rounds: [[p({}), choice, twoCorrect], []],
      answers: { "1/2 と 1/3 を通分すると、分母は？": "8" },
    });
    const { problems, reasons } = await run(f);
    expect(problems).toHaveLength(1);
    expect(reasons.sort()).toEqual(["invalid_shape", "solver_mismatch"]);
  });

  it("子ども向けでない、または出さない言葉・個人情報らしい文字がある問題は出さない", async () => {
    const bad = p({
      role: "focus",
      prompt: "死ね と言われたら？",
      format: { kind: "text", acceptable: ["x"] },
      answer: "x",
    });
    const pii = p({
      role: "stretch",
      prompt: "03-1234-5678 は何？",
      format: { kind: "text", acceptable: ["y"] },
      answer: "y",
    });
    const f = fake({
      rounds: [[p({}), bad, pii], [{ ...choice, prompt: "Q?" }]],
      inappropriate: ["Q?"],
    });
    const { problems, reasons } = await run(f);
    expect(problems).toHaveLength(1);
    expect(reasons).toEqual(["blocked_word", "pii", "inappropriate"]);
  });

  it("計算で確かめた問題でも、適切かどうかは検証役に聞く", async () => {
    const f = fake({
      rounds: [[p({}), choice, stretch]],
      inappropriate: ["1/3 + 1/4 = ?"],
    });
    const { reasons } = await run(f);
    expect(reasons[0]).toBe("inappropriate");
  });

  it("条件（約分して）に合わない答えの問題は出さない", async () => {
    const f = fake({
      rounds: [
        [
          p({
            format: { kind: "numeric", condition: "reduced" },
            answer: "6/12",
          }),
          choice,
          stretch,
        ],
        [],
      ],
    });
    const { reasons } = await run(f);
    expect(reasons).toContain("invalid_shape");
  });

  it("並べ替え・短い文・自己採点も検証役と比べる", async () => {
    const ordering = p({
      role: "same-type",
      prompt: "ならべかえ",
      format: { kind: "ordering", tokens: ["goes", "He", "school", "to"] },
      answer: "He goes to school.",
    });
    const badOrdering = p({
      ...ordering,
      prompt: "x",
      format: { kind: "ordering", tokens: ["He"] },
    });
    const text = p({
      role: "focus",
      prompt: "光合成は？",
      format: { kind: "text", acceptable: ["こうごうせい"] },
      answer: "光合成",
    });
    const self = p({
      role: "stretch",
      prompt: "「植」を書こう",
      format: { kind: "self-check", model: "植" },
      answer: "植",
    });
    const f = fake({
      rounds: [[ordering, text, self, badOrdering]],
      answers: {
        光合成は: "x",
        "光合成は？": "光合成",
        ならべかえ: "He goes to school",
      },
    });
    const { problems, reasons } = await run(f);
    expect(problems.map((q) => q.prompt)).toEqual([
      "ならべかえ",
      "光合成は？",
      "「植」を書こう",
    ]);
    expect(reasons).toEqual(["invalid_shape"]);
  });

  it("検証役の呼び出しが失敗した問題は出さない（検証していない問題は出さない）", async () => {
    const f = fake({
      rounds: [[p({}), choice, stretch], []],
      solveThrows: true,
    });
    const { problems, reasons, meta } = await run(f);
    expect(problems).toHaveLength(0);
    expect(reasons).toEqual(["solver_error", "solver_error", "solver_error"]);
    expect(meta?.verified).toBe(0);
  });

  it("答えが空の問題は出さない", async () => {
    const f = fake({ rounds: [[p({ answer: " " })], []] });
    expect((await run(f)).reasons).toEqual(["invalid_shape"]);
  });

  it("生成が失敗して1問もなければ、エラーを投げる", async () => {
    const err = Object.assign(new Error("x"), { name: "InvalidOutputError" });
    const f = fake({ rounds: [], generateThrows: err });
    await expect(run(f)).rejects.toBe(err);
    // 失敗が続くときは、作り直しをやめる（上限の9回までは呼ばない）
    expect(f.requests).toHaveLength(7);
  });

  it("時間切れなら、そこまでの問題で終え、timedOut を知らせる", async () => {
    const ctrl = new AbortController();
    const base = createMockProvider();
    const slow: AIProvider = {
      ...base,
      async solve(req, ctx) {
        if (req.problem.role !== "same-type") {
          // 止めても返ってこない呼び出し
          setTimeout(() => ctrl.abort(), 5);
          return new Promise(() => {});
        }
        return base.solve(req, ctx);
      },
    };
    const { problems, meta } = await run(slow, input, ctrl.signal);
    expect(problems.map((q) => q.role)).toEqual(["same-type", "same-type"]);
    expect(meta).toMatchObject({ verified: 2, timedOut: true });
  });
});

describe("時間の使い方（Issue 42）", () => {
  afterEach(() => vi.useRealTimers());

  /** 1回の生成に10秒かかる AI。初めの bad 回は、検証に通らない問題を返す */
  function slow(bad: number) {
    let n = 0;
    const base = createMockProvider();
    const provider: AIProvider = {
      ...base,
      async *generateCounterProblems(req) {
        const k = ++n;
        await new Promise((r) => setTimeout(r, 9_600));
        yield {
          value: p({
            role: req.roles[0],
            prompt: `1/${k + 4} + 1/${k + 5} = ?`,
            answer: k <= bad ? "1" : `${2 * k + 9}/${(k + 4) * (k + 5)}`,
          }),
          usage,
        };
      },
      async solve() {
        await new Promise((r) => setTimeout(r, 400));
        return { value: { answer: "", appropriate: true }, usage };
      },
    };
    return provider;
  }

  async function timed(bad: number) {
    vi.useFakeTimers();
    const started = Date.now();
    const ctrl = new AbortController();
    setTimeout(() => ctrl.abort(), GENERATE_TIMEOUT_MS);
    const at: number[] = [];
    let meta: unknown;
    const all = (async () => {
      for await (const line of runPipeline(slow(bad), input, {
        requestId: "r",
        signal: ctrl.signal,
      })) {
        if ("problem" in line) at.push(Date.now() - started);
        else if ("done" in line) meta = line.meta;
      }
      return Date.now() - started;
    })();
    await vi.advanceTimersByTimeAsync(GENERATE_TIMEOUT_MS + 1_000);
    return { at, meta, took: await all };
  }

  it("初めの4問が全部落ちても、時間のうちに3問そろう", async () => {
    const { at, meta, took } = await timed(4);
    expect(at).toHaveLength(3);
    expect(at[0]).toBeLessThanOrEqual(20_000);
    expect(took).toBeLessThan(30_000);
    expect(meta).toMatchObject({ verified: 3, rejected: 4, timedOut: false });
  });

  it("1問だけ落ちたときは、予備で埋めて、作り直しを待たない", async () => {
    const { took, meta } = await timed(1);
    expect(took).toBeLessThanOrEqual(10_000);
    expect(meta).toMatchObject({ verified: 3, rejected: 1 });
  });

  it("全部落ち続けても、時間切れの前に終わる", async () => {
    const { at, meta, took } = await timed(99);
    expect(at).toHaveLength(0);
    expect(took).toBeLessThan(GENERATE_TIMEOUT_MS);
    expect(meta).toMatchObject({ verified: 0, rejected: 9 });
  });

  it("必要な数がそろったら、動いている残りの呼び出しを止める", async () => {
    let signal: AbortSignal | undefined;
    const base = createMockProvider();
    await run({
      ...base,
      generateCounterProblems(req, ctx) {
        signal = ctx.signal;
        return base.generateCounterProblems(req, ctx);
      },
    });
    expect(signal?.aborted).toBe(true);
  });

  it("失敗したエラーの名前を知らせる", async () => {
    const names: string[] = [];
    const f = fake({
      rounds: [],
      generateThrows: Object.assign(new Error("x"), {
        name: "ThrottlingException",
      }),
    });
    await expect(async () => {
      for await (const _ of runPipeline(
        f,
        input,
        { requestId: "r" },
        { onFail: (n) => names.push(n) },
      )) {
        // 1問も出ない
      }
    }).rejects.toThrow("x");
    expect(new Set(names)).toEqual(new Set(["ThrottlingException"]));
  });
});

describe("正しい答えを、書き方の違いで落とさない（Issue 42）", () => {
  const one = async (draft: Partial<ProblemDraft>, solved: string) => {
    const q = p({ prompt: "もんだい", ...draft });
    const { problems, reasons } = await run(
      fake({ rounds: [[q]], answers: { もんだい: solved } }),
    );
    return { problem: problems[0], reasons };
  };

  it.each([
    ["4時間", "4", "4", "時間"],
    ["4 時間", "4時間", "4", "時間"],
    ["24cm²", "24", "24", "cm²"],
    ["1と2/3 L", "5/3", "1と2/3", "L"],
  ])(
    "単位の付いた答え「%s」は、数と単位に分ける",
    async (raw, solved, answer, unit) => {
      const { problem } = await one({ answer: raw }, solved);
      expect(problem).toMatchObject({
        answer,
        format: { kind: "numeric", unit },
      });
    },
  );

  it.each(["5x", "9π", "3以上", "4分の", "2√3"])(
    "「%s」は単位ではないので、数の答えとしては出さない",
    async (raw) => {
      const { problem, reasons } = await one({ answer: raw }, raw);
      expect(problem).toBeUndefined();
      expect(reasons).toEqual(["invalid_shape"]);
    },
  );

  it("作った側に単位がなければ、検証役が付けた単位は外して比べる", async () => {
    expect((await one({ answer: "4" }, "4時間")).problem?.answer).toBe("4");
  });

  it("単位や数が違えば、出さない", async () => {
    expect((await one({ answer: "4時間" }, "240分")).reasons).toEqual([
      "solver_mismatch",
    ]);
    expect((await one({ answer: "4時間" }, "4分")).reasons).toEqual([
      "solver_mismatch",
    ]);
    for (const solved of ["5時間", "4x", "4以上", "4あまり1"])
      expect((await one({ answer: "4" }, solved)).reasons).toEqual([
        "solver_mismatch",
      ]);
  });

  it.each(["7あまり2", "7 余り 2", "7…2", "7...2"])(
    "あまりのある答えを「%s」と書いても通る",
    async (solved) => {
      const { problem } = await one({ answer: "7 あまり 2" }, solved);
      expect(problem).toMatchObject({
        answer: "7あまり2",
        format: { kind: "text", acceptable: ["7あまり2", "7余り2", "7…2"] },
      });
    },
  );

  it("あまりが違えば、出さない", async () => {
    expect((await one({ answer: "7あまり2" }, "7あまり1")).reasons).toEqual([
      "solver_mismatch",
    ]);
  });

  it("検証役には、答えの文字の種類だけを伝え、答えは渡さない", async () => {
    const seen: unknown[] = [];
    const base = createMockProvider();
    const answers = ["こうごうせい", "光合成", "goes", "3x+2"];
    const queue = answers.map((answer, i) =>
      p({
        prompt: `もんだい${"あいうえ"[i]}`,
        answer,
        format: { kind: "text", acceptable: [answer] },
      }),
    );
    await run({
      ...base,
      async *generateCounterProblems() {
        const value = queue.shift();
        if (value) yield { value, usage };
      },
      async solve(req) {
        seen.push(req.writtenIn);
        expect(JSON.stringify(solvePrompt.user(req))).not.toMatch(
          /こうごうせい|光合成|goes|3x/,
        );
        return { value: { answer: "", appropriate: true }, usage };
      },
    });
    expect(seen).toEqual(["hiragana", "kanji", "english", undefined]);
  });
});

describe("ふりがな（BR-6-7）", () => {
  it("合わない読みを捨て、読みも安全のチェックに入れる", async () => {
    const withRuby = p({
      ruby: [
        { word: "円周率", reading: "えんしゅうりつ" }, // 文にない → 捨てる
      ],
    });
    const badReading = p({
      role: "focus",
      prompt: "漢字の読みを書こう",
      format: { kind: "text", acceptable: ["x"] },
      answer: "x",
      ruby: [{ word: "漢字", reading: "ころす" }],
    });
    const f = fake({
      rounds: [[withRuby, badReading, stretch], []],
    });
    const { problems, reasons } = await run(f);
    expect(problems[0].ruby).toBeUndefined();
    expect(reasons).toContain("blocked_word");
  });

  it("偽物の AI のふりがなは残る", async () => {
    const { problems } = await run(createMockProvider());
    expect(problems[1].ruby?.map((r) => r.word)).toContain("通分");
  });
});
