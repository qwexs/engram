import { expect, test } from "bun:test";
import { buildRethinkProposalPrompt, sha256Digest } from "../src/oll/handoff-v2";
import { buildRethinkProposalPromptV3 } from "../src/oll/handoff-v3";

const expected = {
  batchId: "nightly-test", workspaceId: "example", evaluationId: crypto.randomUUID(),
  runId: crypto.randomUUID(), phase: "hb-rethink", attempt: 1, policyVersion: 1,
  contextDigest: sha256Digest("test"), expectedHandoffPath: "/tmp/example.json",
  signalRevisions: { [crypto.randomUUID()]: 1 },
} as const;

test("both evaluator paths retain transfer criteria even with custom boundaries", () => {
  const input = { contextSnapshot: {}, expected, policyBoundaries: ["custom"] };
  const v3 = buildRethinkProposalPromptV3({ ...input, expected: {
    ...expected, candidateRevisions: { [sha256Digest("item")]: 1 },
  } });
  for (const prompt of [buildRethinkProposalPrompt(input), v3]) {
    const instructions = prompt.split("Immutable context snapshot")[0];
    for (const term of ["zero new rules", "explicit standing", "two independent tasks",
      "different future brief", "no rule", "scoped preference", "custom"]) {
      expect(instructions).toContain(term);
    }
  }
  expect(v3).toContain('disposition="ignored", ignoreReason="not_reusable"');
  expect(v3).toContain("actions=[]");
});

test("a single objective defect can inform method but not grant standing authority", () => {
  const input = { contextSnapshot: {}, expected };
  for (const prompt of [buildRethinkProposalPrompt(input), buildRethinkProposalPromptV3({
    ...input, expected: { ...expected, candidateRevisions: { [sha256Digest("failure")]: 1 } },
  })]) {
    const policy = prompt.split("Immutable context snapshot")[0];
    for (const term of ["For user preferences", "one evidenced failure", "objective defect",
      "repeatable check", "agent suggestion alone is not evidence", "Never infer permissions",
      "wrong annual total", "one cover color"]) expect(policy).toContain(term);
  }
});
