import { expect, test } from "bun:test";
import { contextualEvidenceCatalog, runContextualShadow } from "../src/memory-observation/contextual-observation";
import { contextualBatchObservations } from "../src/memory-observation/contextual-batch-observation";
import { sha256 } from "../src/memory-observation/ledger";
import { fixture, now } from "./fixtures/memory-observation/contextual/bundle";
import { RULE_TRANSFER_POLICY } from "../src/oll/rethink-transfer";

async function classify(text: string) {
  const bundle = fixture([text]);
  const entry = contextualEvidenceCatalog(bundle).find(e => e.span.role === "user")!;
  const output = JSON.stringify({
    schema: "engram.memory-contextual-source-ledger.v1",
    assertions: [{ id: "a1", section: "events", text, subject: "workflow", resolution: "explicit",
      actorRef: "user", status: "unknown", spans: [{ evidenceId: entry.id, purpose: "assertion" }] }],
    sourceRecords: [{ traceId: entry.span.traceId, kind: "asserted", assertionIds: ["a1"], reason: "Direct comment." }],
  });
  const { observation } = await runContextualShadow({ bundle, model: "fixture/model", maxTokens: 2048,
    now: () => now, complete: async request => ({ output, resolvedModel: request.model }) });
  return contextualBatchObservations({ schema: "engram.memory-contextual-output.v2",
    assertions: observation.assertions, dispositions: observation.dispositions }, bundle, sha256("policy"), now);
}

test("explicit missed action is reviewable without inventing approval or duplicating a note", async () => {
  for (const text of ["Тут ты должна была запустиь новый вариант. Нет инициативы, плохо плохо",
    "Ты должен был проверить расчёт, а не спрашивать меня."]) {
    const notes = await classify(text);
    expect(notes).toHaveLength(1);
    expect(notes[0]!.observationClass).toBe("episodic.decision");
    expect(notes[0]!.payload.outcomeStatus).toBe("unknown");
    expect(notes[0]!.context.spans[0]!.quote).toBe(text);
  }
});

test("dissatisfaction, task edits, quotes and questions remain events", async () => {
  for (const text of ["Нет инициативы", "Ты должна была поменять цвет.",
    "«Ты должна была проверить, а не спрашивать»", "Ты должна была проверить, а не спрашивать?",
    "Если ты должна была проверить, а не спрашивать, обсудим это."]) {
    expect((await classify(text))[0]!.observationClass).toBe("episodic.event");
  }
});

test("method transfer excludes a second instance and keeps authority separate", () => {
  for (const phrase of ["two different object classes", "Another instance of the same object is not enough",
    "never expands its authorized audience", "process feedback independently", "Do not infer consent"])
    expect(RULE_TRANSFER_POLICY).toContain(phrase);
});
