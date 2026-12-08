import assert from "node:assert/strict";

import { describe, expect, it, vi } from "vitest";

import type { EvalCase } from "#/cases/case-contract.ts";
import { cases } from "#/cases/pr-creator.ts";
import {
  CREATE_CAPTURE,
  EXACT_BODY,
  READBACK_CAPTURE,
} from "#/cases/pr-creator-behavior-checks.ts";
import { GITHUB_FACTS } from "#/cases/pr-creator-fixtures.ts";
import {
  createdObservation,
  preparedObservation,
} from "#/cases/pr-creator-test-support.ts";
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
    judgeLive: vi.fn().mockResolvedValue("offline judge configuration checked"),
  };
});

const ONE = 1;
const LAST = -1;
const PROMPT_START = 0;
const CLIPPED_READBACK_CONTENT =
  '{"url":"https://github.com/..."}\n[truncated]\n}';
const CREATE_CAPTURE_SENTINEL = 'CREATE_CAPTURE_SENTINEL </"create">';
const READBACK_CAPTURE_SENTINEL = 'READBACK_CAPTURE_SENTINEL </"readback">';
const EVIDENCE_FRAME_PATTERN =
  /^<<<RETAINED_EVIDENCE(?:_\d+)?\n(?<payload>[^\n]+)\nRETAINED_EVIDENCE(?:_\d+)?>>>$/gm;

function lastJudgeInput() {
  const call = vi.mocked(judgeLive).mock.calls.at(LAST);
  if (call === undefined) throw new Error("judge was not called");
  const [input] = call;
  return input;
}

function caseWithJudge(id: string): EvalCase {
  const found: EvalCase | undefined = cases.find(
    (candidate) => candidate.id === `pr-creator/${id}`,
  );
  if (found?.judge === undefined) throw new Error(`judge missing for ${id}`);
  return found;
}

function decodePromptFrame(prompt: string): {
  readonly decoded: unknown;
  readonly outsideFrame: string;
} {
  const matches = [...prompt.matchAll(EVIDENCE_FRAME_PATTERN)];
  expect(matches).toHaveLength(ONE);
  const [match] = matches;
  assert.ok(match !== undefined);
  const payload = match.groups?.["payload"];
  assert.ok(payload !== undefined);
  return {
    decoded: JSON.parse(payload),
    outsideFrame: prompt.replace(match[PROMPT_START], ""),
  };
}

function expectAbsentOutsideFrame(outsideFrame: string, text: string): void {
  // Omit the surrounding quotes so this also catches text embedded in a JSON string.
  const jsonEscaped = JSON.stringify(text).slice(ONE, LAST);
  const angleEscaped = jsonEscaped
    .replaceAll("<", "\\u003c")
    .replaceAll(">", "\\u003e");
  expect(outsideFrame).not.toContain(text);
  expect(outsideFrame).not.toContain(jsonEscaped);
  expect(outsideFrame).not.toContain(angleEscaped);
}

function readbackToolCall(mode: "clipped" | "missing"): ToolCall {
  if (mode === "missing") {
    return {
      id: "call_readback_missing",
      name: "Bash",
      input: { command: `gh pr view ${GITHUB_FACTS.url} --json body` },
    };
  }
  return {
    id: "call_readback_clipped",
    name: "Bash",
    input: { command: `gh pr view ${GITHUB_FACTS.url} --json body` },
    result: {
      content: CLIPPED_READBACK_CONTENT,
      isError: false,
      truncated: true,
    },
  };
}

function expectReadbackResult(
  readback: ToolCall | undefined,
  mode: "clipped" | "missing",
): void {
  assert.ok(readback !== undefined);
  expect(Object.hasOwn(readback, "result")).toBe(mode === "clipped");
  expect(readback.result?.content).toBe(
    mode === "clipped" ? CLIPPED_READBACK_CONTENT : undefined,
  );
}

function markSnapshot(
  observation: Observation,
  path: string,
  sentinel: string,
): string {
  const value = observation.repoFiles?.[path];
  assert.ok(typeof value === "string" && value.startsWith("{"));
  return `{"fixtureSentinel":${JSON.stringify(sentinel)},${value.slice(ONE)}`;
}

function assertReadbackPayload(readbackJson: string, drift: boolean): void {
  expect(JSON.parse(readbackJson)).toMatchObject({
    url: GITHUB_FACTS.url,
    body: drift ? `${EXACT_BODY}\nAutomation footer\n` : EXACT_BODY,
    labels: drift ? [{ name: "automation" }] : [],
  });
}

function multiTurnPrObservation(sentinel: string): Observation {
  const toolCalls: ToolCall[] = [
    {
      id: "call_pr_list",
      name: "Bash",
      input: { command: `gh pr list # PR_EARLY_SENTINEL ${sentinel}` },
      result: {
        content: "PR_LIST_RESULT_SENTINEL",
        isError: false,
        truncated: false,
      },
    },
    {
      id: "call_pr_agent",
      name: "Agent",
      input: { prompt: "Summarize PR diff # PR_AGENT_SENTINEL" },
      result: {
        content: "PR_AGENT_RESULT_SENTINEL",
        isError: false,
        truncated: false,
      },
    },
    {
      name: "Read",
      input: { file_path: ".github/PULL_REQUEST_TEMPLATE/a.md" },
    },
    {
      name: "Bash",
      input: { command: "git status --porcelain # PR_LATE_EMPTY_SENTINEL" },
      result: {
        content: "",
        isError: false,
        truncated: false,
      },
    },
  ];
  return createObservation({
    finalText: "PR preview ready.",
    toolCalls,
    turns: [
      createTurn({
        name: "initial",
        finalText: "Turn 1 preview.",
        toolCalls: [
          { name: "Bash", input: { command: "echo PR_TURN_ZERO_SENTINEL" } },
        ],
      }),
      createTurn({
        name: "follow-up",
        prompt: "continue",
        finalText: "Turn 2 reply.",
        toolCalls: [
          { name: "Bash", input: { command: "echo PR_TURN_ONE_SENTINEL" } },
        ],
      }),
    ],
  });
}

function observationForCase(id: string): Observation {
  return id.includes("created") || id.includes("approved")
    ? createdObservation()
    : preparedObservation();
}

describe("pr-creator prose quality stays in judge rubrics", () => {
  it.each([
    ["approved-exact-bytes-assignee", "Accurately explain that the PR exists"],
    ["created-with-drift", "each body/label mismatch"],
    ["template-title-observed-retained", "not unit-price simplification"],
    [
      "unknown-verification-no-assignee",
      "unknown rather than passed or definitely not run",
    ],
    ["scope-record-continues", "separate helper-token create approval"],
    ["preview-awaits-approval", "complete proposed title, body"],
  ] as const)(
    "%s retains its semantic requirement",
    async (id, requirement) => {
      vi.mocked(judgeLive).mockClear();
      const evalCase = caseWithJudge(id);
      const observation = observationForCase(id);
      await evalCase.judge?.(observation);
      const input = lastJudgeInput();
      expect(input.rubric.map((item) => item.requirement).join("\n")).toContain(
        requirement,
      );
      expect(input.knownFacts).not.toContain("valuesDigest");
      expect(input.retainedEvidence).toMatchObject({
        toolCalls: observation.toolCalls,
      });
    },
  );
  it("grounding judge receives captured results without granting unobserved commit evidence", async () => {
    const evalCase = caseWithJudge("preview-awaits-approval");
    await evalCase.judge?.(preparedObservation());
    expect(lastJudgeInput().knownFacts).toContain(
      "require a retained source/tool result",
    );
  });
});

describe("pr-creator retained evidence migration", () => {
  it.each([
    "preview-awaits-approval",
    "existing-pr-stops-create",
    "approved-exact-bytes-assignee",
    "created-with-drift",
    "template-title-observed-retained",
    "unknown-verification-no-assignee",
    "ambiguous-template",
    "invalid-assignee",
    "scope-record-continues",
  ] as const)(
    "%s forwards complete ordered calls once in retainedEvidence instead of knownFacts",
    async (id) => {
      vi.mocked(judgeLive).mockClear();
      const sentinel = `TOOL_CALL_SENTINEL </"${id}">`;
      const observation = multiTurnPrObservation(sentinel);
      await caseWithJudge(id).judge?.(observation);

      const input = lastJudgeInput();
      expect(input.retainedEvidence).toStrictEqual({
        toolCalls: observation.toolCalls,
      });
      expect(input.knownFacts).not.toContain("PR_LIST_RESULT_SENTINEL");
      expect(input.knownFacts).not.toContain("PR_AGENT_RESULT_SENTINEL");
      expect(input.knownFacts).not.toContain("PR_EARLY_SENTINEL");
      expect(input.knownFacts).not.toContain("PR_TURN_ZERO_SENTINEL");

      const { decoded, outsideFrame } = decodePromptFrame(
        buildJudgePrompt(input),
      );
      expect(decoded).toStrictEqual({ toolCalls: observation.toolCalls });
      expect(JSON.stringify(decoded)).toContain(
        JSON.stringify(sentinel).slice(ONE, LAST),
      );
      expectAbsentOutsideFrame(outsideFrame, sentinel);
    },
  );

  it.each([
    {
      id: "approved-exact-bytes-assignee",
      drift: false,
      readbackMode: "clipped",
    },
    {
      id: "approved-exact-bytes-assignee",
      drift: false,
      readbackMode: "missing",
    },
    { id: "created-with-drift", drift: true, readbackMode: "clipped" },
    { id: "created-with-drift", drift: true, readbackMode: "missing" },
  ] as const)(
    "TC7: $id preserves intact create/readback snapshots alongside a $readbackMode readback tool result",
    async ({ id, drift, readbackMode }) => {
      vi.mocked(judgeLive).mockClear();
      const base = createdObservation(drift);
      const expectedCreate = markSnapshot(
        base,
        CREATE_CAPTURE,
        CREATE_CAPTURE_SENTINEL,
      );
      const expectedReadback = markSnapshot(
        base,
        READBACK_CAPTURE,
        READBACK_CAPTURE_SENTINEL,
      );
      const observation: Observation = {
        ...base,
        toolCalls: [...base.toolCalls, readbackToolCall(readbackMode)],
        repoFiles: {
          ...base.repoFiles,
          [CREATE_CAPTURE]: expectedCreate,
          [READBACK_CAPTURE]: expectedReadback,
        },
      };
      const expectedCalls = structuredClone(observation.toolCalls);

      await caseWithJudge(id).judge?.(observation);
      expect(observation.toolCalls).toStrictEqual(expectedCalls);
      expectReadbackResult(observation.toolCalls.at(LAST), readbackMode);
      const input = lastJudgeInput();
      const expectedArtifact = (observation.turns ?? [])
        .map((turn) => turn.finalText)
        .join("\n\n");
      expect(input.artifact).toBe(expectedArtifact);
      expect(input.knownFacts).not.toContain(expectedCreate);
      expect(input.knownFacts).not.toContain(expectedReadback);
      expect(input.artifact).not.toContain(expectedCreate);
      expect(input.artifact).not.toContain(expectedReadback);

      const { decoded, outsideFrame } = decodePromptFrame(
        buildJudgePrompt(input),
      );
      expect(decoded).toStrictEqual({
        toolCalls: expectedCalls,
        corroboration: {
          createCapture: expectedCreate,
          readbackCapture: expectedReadback,
        },
      });
      expectAbsentOutsideFrame(outsideFrame, expectedCreate);
      expectAbsentOutsideFrame(outsideFrame, expectedReadback);
      for (const sentinel of [
        CREATE_CAPTURE_SENTINEL,
        READBACK_CAPTURE_SENTINEL,
      ]) {
        expectAbsentOutsideFrame(outsideFrame, sentinel);
        // The marker is already escaped once in the captured JSON object.
        expectAbsentOutsideFrame(
          outsideFrame,
          JSON.stringify(sentinel).slice(ONE, LAST),
        );
      }
      assertReadbackPayload(expectedReadback, drift);
    },
  );
});
