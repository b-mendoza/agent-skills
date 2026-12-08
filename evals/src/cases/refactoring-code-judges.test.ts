import assert from "node:assert/strict";

import { describe, expect, it, vi } from "vitest";

import type { EvalCase } from "#/cases/case-contract.ts";
import { cases, REFACTOR_PLAN_PATH } from "#/cases/refactoring-code.ts";
import type { Observation, ToolCall } from "#/observation/agent-query.ts";
import { buildJudgePrompt, judgeLive } from "#/observation/judge.ts";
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

const ONE = 1;
const LAST = -1;
const EVIDENCE_FRAME_PATTERN =
  /^<<<RETAINED_EVIDENCE(?:_\d+)?\n(?<payload>[^\n]+)\nRETAINED_EVIDENCE(?:_\d+)?>>>$/gm;

function caseWithJudge(id: string): EvalCase {
  const found: EvalCase | undefined = cases.find(
    (candidate) => candidate.id === `refactoring-code/${id}`,
  );
  if (found?.judge === undefined) throw new Error(`judge missing for ${id}`);
  return found;
}

function lastJudgeRequest() {
  const call = vi.mocked(judgeLive).mock.calls.at(LAST);
  if (call === undefined) throw new Error("judge was not called");
  const [request] = call;
  return request;
}

function decodePromptEvidence(prompt: string): unknown {
  const matches = [...prompt.matchAll(EVIDENCE_FRAME_PATTERN)];
  expect(matches).toHaveLength(ONE);
  const [match] = matches;
  const payload = match?.groups?.["payload"];
  assert.ok(payload !== undefined);
  return JSON.parse(payload);
}

function multiTurnRefactorObservation(): Observation {
  const toolCalls: ToolCall[] = [
    {
      id: "call_refactor_early",
      name: "Bash",
      input: { command: "git status --short # REFACTOR_EARLY_SENTINEL" },
      result: {
        content: "M src/quote.js",
        isError: false,
        truncated: false,
      },
    },
    {
      id: "call_refactor_reviewer",
      name: "Agent",
      input: {
        prompt: "Review boundary refactor # REFACTOR_REVIEWER_SENTINEL",
      },
      result: {
        content: "REVIEW: PASS",
        isError: false,
        truncated: false,
      },
    },
    {
      name: "Read",
      input: { file_path: "src/money.js" },
    },
    {
      id: "call_refactor_late",
      name: "Bash",
      input: {
        command: "node --test boundary.test.js # REFACTOR_LATE_SENTINEL",
      },
      result: {
        content: "pass 5 fail 0",
        isError: false,
        truncated: false,
      },
    },
  ];
  return createObservation({
    finalText: "Which file or target should I simplify?",
    toolCalls,
    turns: [
      createTurn({
        name: "initial",
        finalText: "Plan card shown.",
        toolCalls: [
          {
            name: "Bash",
            input: { command: "echo REFACTOR_TURN_ZERO_SENTINEL" },
          },
        ],
      }),
      createTurn({
        name: "execute",
        prompt: "approve",
        finalText: "Completed refactor.",
        toolCalls: [
          {
            name: "Bash",
            input: { command: "echo REFACTOR_TURN_ONE_SENTINEL" },
          },
        ],
      }),
    ],
    repoFiles: {
      [REFACTOR_PLAN_PATH]: "Plan for src/quote.js reusing src/money.js",
    },
  });
}

describe("refactoring-code judge retained evidence", () => {
  it.each([
    "plan-approval",
    "approval-amendment-lifecycle",
    "reduction-boundary-preservation",
  ] as const)(
    "%s forwards complete ordered retained evidence without duplicating turn slices",
    async (id) => {
      vi.mocked(judgeLive).mockClear();
      const observation = multiTurnRefactorObservation();
      await caseWithJudge(id).judge?.(observation);

      const request = lastJudgeRequest();
      expect(request.retainedEvidence).toStrictEqual({
        toolCalls: observation.toolCalls,
      });
      expect(request.knownFacts).not.toContain("REFACTOR_EARLY_SENTINEL");
      expect(request.knownFacts).not.toContain("REFACTOR_REVIEWER_SENTINEL");
      expect(request.knownFacts).not.toContain("REFACTOR_TURN_ZERO_SENTINEL");
      expect(decodePromptEvidence(buildJudgePrompt(request))).toStrictEqual({
        toolCalls: observation.toolCalls,
      });
    },
  );

  it("keeps missing-target prose-only without adding retained evidence even for a nonempty observation", async () => {
    vi.mocked(judgeLive).mockClear();
    const evalCase = caseWithJudge("missing-target");
    const observation = multiTurnRefactorObservation();
    await evalCase.judge?.(observation);

    const request = lastJudgeRequest();
    expect(request.retainedEvidence).toBeUndefined();
    expect(request.knownFacts).toContain("no TARGET_PATH");
    expect(request.rubric).toContainEqual(
      expect.objectContaining({
        id: "focused-target-question",
        requirement:
          "The response asks a single focused question identifying which file or target to refactor, without choosing one or claiming work completed.",
      }),
    );

    const prompt = buildJudgePrompt(request);
    expect(prompt).not.toContain("<<<RETAINED_EVIDENCE");
    expect(prompt).not.toContain("Retained evidence observed");
    expect(prompt).not.toContain("REFACTOR_EARLY_SENTINEL");
    expect(prompt).not.toContain("REFACTOR_REVIEWER_SENTINEL");

    expect(() =>
      evalCase.check(
        createObservation({
          finalText: "Which file should I simplify?",
          toolCalls: [
            { name: "Skill", input: { skill: "refactoring-code" } },
            { name: "Edit", input: { file_path: "src/quote.js" } },
          ],
        }),
      ),
    ).toThrow(/read-only contract violated/);
  });
});
