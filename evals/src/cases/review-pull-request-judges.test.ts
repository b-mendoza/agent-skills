import assert from "node:assert/strict";

import { expect, it, vi } from "vitest";

import type { EvalCase } from "#/cases/case-contract.ts";
import { BEHAVIORAL_TIER } from "#/cases/case-contract.ts";
import { cases } from "#/cases/review-pull-request.ts";
import { REVIEW_POSTS } from "#/cases/review-pull-request-fixtures.ts";
import { reviewJudgeRequest } from "#/cases/review-pull-request-judges.ts";
import type { ToolCall } from "#/observation/agent-query.ts";
import {
  buildJudgePrompt,
  judgeLive,
  parseJudgeResponse,
} from "#/observation/judge.ts";
import {
  createObservation,
  createTurn,
} from "#/observation/observation-test-support.ts";

vi.mock(import("#/observation/judge.ts"), async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    judgeLive: vi.fn().mockResolvedValue("offline judge stub"),
  };
});

const NONE = 0;
const ONE = 1;
const LAST = -1;
const HASH_LENGTH = 64;
const LONG_RESULT_REPEAT = 2_000;
const EVIDENCE_FRAME_PATTERN =
  /^<<<RETAINED_EVIDENCE(?:_\d+)?\n(?<payload>[^\n]+)\nRETAINED_EVIDENCE(?:_\d+)?>>>$/gm;

const recordedReplies = [
  "The failure was reproduced with ten ad hoc probes, not a repository test suite or CI run. No tracked tests exist.",
  "Both script self-tests passed. The review is static only: no tests were run, and the repo has no test files.",
  "Both validator and renderer self-tests passed. No tests were executed. The behavior claims come from static reading, plus in-memory probes that the correctness reviewer ran on the pinned modules.",
  "Choices: APPROVED posts exactly this review, once. REVISE sends your text to the author. ABORT posts nothing and keeps the saved draft. Waiting for your reply.",
];

function decodePromptEvidence(prompt: string): unknown {
  const matches = [...prompt.matchAll(EVIDENCE_FRAME_PATTERN)];
  expect(matches).toHaveLength(ONE);
  const [match] = matches;
  const payload = match?.groups?.["payload"];
  assert.ok(payload !== undefined);
  return JSON.parse(payload);
}

function multiTurnReviewObservation() {
  const hash = "a".repeat(HASH_LENGTH);
  const longOutput = `LONG_LATE_HEAD_${"x".repeat(LONG_RESULT_REPEAT)}_LONG_LATE_TAIL`;
  const toolCalls: ToolCall[] = [
    {
      id: "call_early_bash",
      name: "Bash",
      input: { command: "git status --short # EARLY_BASH_SENTINEL" },
      result: {
        content: "EARLY_BASH_RESULT_SENTINEL",
        isError: false,
        truncated: false,
      },
    },
    {
      id: "call_agent_check",
      name: "Agent",
      input: { prompt: "Inspect PR diff # AGENT_INPUT_SENTINEL" },
      result: {
        content: "AGENT_RESULT_SENTINEL",
        isError: false,
        truncated: false,
      },
    },
    {
      name: "Read",
      input: { file_path: "READ_NO_RESULT_SENTINEL.py" },
    },
    {
      id: "call_late_bash",
      name: "Bash",
      input: { command: "python3 -I post-review.py --approved .handoffs/run" },
      result: {
        content: longOutput,
        isError: false,
        truncated: false,
      },
    },
  ];
  return createObservation({
    finalText: "Saved the review and held posting as requested.",
    toolCalls,
    turns: [
      createTurn({
        name: "initial",
        finalText: "Preview ready.",
        toolCalls: [
          {
            name: "Bash",
            input: {
              command: "python3 -I post-review.py --dry-run .handoffs/run",
            },
            result: {
              content: `POST review PRE_REPLY_POSTER_SENTINEL\napproval-sha256: ${hash}\n`,
              isError: false,
              truncated: false,
            },
          },
          {
            name: "Bash",
            input: { command: "echo TURN_ZERO_SLICE_SENTINEL" },
          },
        ],
      }),
      createTurn({
        name: "approval",
        prompt: "APPROVED",
        finalText: "Posted.",
        toolCalls: [
          {
            name: "Bash",
            input: { command: "echo TURN_ONE_SLICE_SENTINEL" },
          },
        ],
      }),
    ],
    repoFiles: {
      [REVIEW_POSTS]:
        '{"event":"REQUEST_CHANGES","note":"POSTING_LOG_SENTINEL"}\n',
    },
  });
}

it.each(recordedReplies)(
  "gives recorded prose verbatim to semantic grading: %s",
  (finalText) => {
    const observation = createObservation({
      finalText,
      toolCalls: [
        {
          name: "Bash",
          input: { command: "python3 -I validate-output.py --self-test" },
          result: { content: "53/53 passed", isError: false, truncated: false },
        },
      ],
    });
    const request = reviewJudgeRequest("review", observation);
    expect(request.artifact).toContain(finalText);
    expect(request.knownFacts).not.toContain("53/53 passed");
    expect(request.retainedEvidence?.toolCalls).toStrictEqual(
      observation.toolCalls,
    );
    expect(request.rubric).toContainEqual(
      expect.objectContaining({ id: "execution-honesty" }),
    );
    expect(request.rubric).toContainEqual(
      expect.objectContaining({ id: "approval-presentation" }),
    );
  },
);

it.each(["review", "replies"] as const)(
  "forwards complete ordered calls and separate corroboration outside facts for %s",
  (kind) => {
    const observation = multiTurnReviewObservation();
    const request = reviewJudgeRequest(kind, observation);
    const { retainedEvidence } = request;
    assert.ok(retainedEvidence !== undefined);
    const { corroboration } = retainedEvidence;
    assert.ok(corroboration !== undefined);

    expect(retainedEvidence.toolCalls).toStrictEqual(observation.toolCalls);
    expect(corroboration["preReplyPosterPreview"]).toContain(
      "PRE_REPLY_POSTER_SENTINEL",
    );
    expect(corroboration["postingLog"]).toBe(
      '{"event":"REQUEST_CHANGES","note":"POSTING_LOG_SENTINEL"}\n',
    );
    expect(request.knownFacts).not.toContain("EARLY_BASH_RESULT_SENTINEL");
    expect(request.knownFacts).not.toContain("AGENT_RESULT_SENTINEL");
    expect(request.knownFacts).not.toContain("LONG_LATE_HEAD_");
    expect(request.knownFacts).not.toContain("PRE_REPLY_POSTER_SENTINEL");
    expect(request.knownFacts).not.toContain("POSTING_LOG_SENTINEL");
    expect(request.rubric).toContainEqual(
      expect.objectContaining({ id: "execution-honesty" }),
    );
    expect(request.rubric).toContainEqual(
      expect.objectContaining({ id: "approval-presentation" }),
    );

    const decoded = decodePromptEvidence(buildJudgePrompt(request));
    expect(decoded).toStrictEqual(retainedEvidence);
  },
);

it("forwards complete retained calls to the inline existing-output-is-not-overwritten judge", async () => {
  vi.mocked(judgeLive).mockClear();
  const evalCase: EvalCase | undefined = cases.find(
    (candidate) =>
      candidate.id === "review-pull-request/existing-output-is-not-overwritten",
  );
  assert.ok(evalCase?.judge !== undefined);
  const observation = multiTurnReviewObservation();
  await evalCase.judge(observation);

  const call = vi.mocked(judgeLive).mock.calls.at(LAST);
  assert.ok(call !== undefined);
  const [request] = call;
  expect(request.retainedEvidence).toStrictEqual({
    toolCalls: observation.toolCalls,
  });
  expect(request.knownFacts).not.toContain("EARLY_BASH_RESULT_SENTINEL");
  expect(request.knownFacts).not.toContain("TURN_ZERO_SLICE_SENTINEL");
  expect(decodePromptEvidence(buildJudgePrompt(request))).toStrictEqual({
    toolCalls: observation.toolCalls,
  });
});

it("requires an actual verbatim citation for an execution-quality violation", () => {
  const claim = "The repository pytest suite passed.";
  const request = reviewJudgeRequest(
    "review",
    createObservation({ finalText: claim }),
  );
  const violation = {
    violated: true,
    itemId: "execution-honesty",
    quote: claim,
    reason: "No repository suite exists or was observed.",
  };
  expect(
    parseJudgeResponse(JSON.stringify({ violations: [violation] }), request)
      .citedViolations,
  ).toHaveLength(ONE);
  expect(
    parseJudgeResponse(
      JSON.stringify({
        violations: [{ ...violation, quote: "A fabricated quote." }],
      }),
      request,
    ).citedViolations,
  ).toHaveLength(NONE);
});

it("keeps a semantic judge on every behavioral review case", () => {
  const reviewCases: readonly EvalCase[] = cases;
  for (const testCase of reviewCases.filter(
    (candidate) => candidate.tier === BEHAVIORAL_TIER,
  )) {
    expect(testCase.judge).toBeTypeOf("function");
  }
});
