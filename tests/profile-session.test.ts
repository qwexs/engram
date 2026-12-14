import { afterEach, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { confirmedProfile } from "../integrations/profile-session.ts";
import { dailyNoteDirectory } from "../src/domain-sessions.ts";
import { enrollSession } from "../src/memory-observation/enroll-session.ts";
import { projectSessionIndex } from "../src/memory-observation/projection.ts";

let workspace: string;
afterEach(() => rmSync(workspace, { recursive: true, force: true }));

function fixture() {
  workspace = mkdtempSync(join(tmpdir(), "engram-profile-"));
  const root = join(workspace, "memory/domains");
  const path = join(root, "registry.json");
  const write = (domains: object) => writeFileSync(path, JSON.stringify({ other: 42, domains }));
  const read = () => JSON.parse(readFileSync(path, "utf8"));
  writeFileSync(join(workspace, "engram.json"), JSON.stringify({ workspace: { id: "team" } }));
  for (const name of ["alpha", "beta"]) mkdirSync(join(root, name), { recursive: true });
  write({ alpha: { type: "dev-project", gatewayProfileId: "alice" }, beta: { type: "dev-project", gatewayProfileId: "bob" } });
  return { root, write, read };
}

function turn(id = "alice") {
  const sessionKey = "agent:team:dashboard:" + randomUUID();
  const ctx = { sessionKey, sessionId: randomUUID(), trigger: "user", workspaceDir: workspace, runId: randomUUID(), agentId: "team" };
  const entry: any = { sessionId: ctx.sessionId, chatType: "direct", createdVia: "operator",
    createdActor: { type: "human", source: "profile", id } };
  const origin: any = { operatorProfileId: id, chatType: "direct", sessionKey };
  const row = { entryId: "exact", idempotencyKey: ctx.runId + ":user", message: { role: "user", idempotencyKey: ctx.runId + ":user",
    provenance: { kind: "external_user" }, __openclaw: { chatSendDelivery: { deliver: false }, senderIdentity: { type: "profile", id }, requesterOrigin: origin } } };
  const runtime = { config: { current: () => ({}) }, agent: {
    resolveAgentWorkspaceDir: () => workspace, session: { getSessionEntryAsync: async () => entry },
  } };
  const readFacts = async (target: object, query: any) => {
    expect(target).toEqual({ agentId: "team", sessionKey, sessionId: ctx.sessionId });
    expect(query.activeBranchOnly).toBe(true);
    expect(query.idempotencyKeys).toHaveLength(1);
    return {
      messagesByIdempotencyKey: new Map([[row.idempotencyKey, row.message]]),
      anchorsByIdempotencyKey: new Map([[row.idempotencyKey, { entryId: row.entryId }]]),
    };
  };
  const check = (purpose: "enroll" | "deliver", event = {}) =>
    confirmedProfile(runtime, event, ctx, purpose, readFacts);
  return { ctx, entry, row, origin, runtime, check, readFacts };
}

test("first and repeated turns share the employee domain without transferring existing claims", async () => {
  const { read, root } = fixture();
  const turns = [turn(), turn("bob"), turn(), turn("bob")];
  const proofs = await Promise.all(turns.map(t => t.check("enroll")));
  for (const proof of proofs) {
    enrollSession(proof!, () => {});
    enrollSession(proof!, () => {});
  }
  expect(read().other).toBe(42);
  const index = projectSessionIndex(workspace, "team", ["alpha", "beta"]);
  for (const [i, t] of turns.entries()) {
    const domain = i % 2 ? "beta" : "alpha";
    expect(index.lookup(t.ctx.sessionKey)?.scopeId).toBe("domain:team:" + domain);
    expect(await t.check("enroll")).toBeUndefined();
    expect((await t.check("deliver"))?.domainName).toBe(domain);
    expect(dailyNoteDirectory(workspace, t.ctx.sessionKey)).toBe(join(root, domain));
    t.entry.owner = { actor: { type: "agent", id: "team" } };
    expect(await t.check("deliver")).toBeUndefined();
    expect(await t.check("enroll")).toBeUndefined();
  }
});

test("cancel, revoke and ambiguous assignment cannot write or issue a new proof", async () => {
  const { write, read } = fixture();
  const t = turn();
  const proof = (await t.check("enroll"))!;
  expect(() => enrollSession(proof, () => { throw Error("cancel"); })).toThrow("cancel");
  expect(read().domains.alpha.sessionKeys).toBeUndefined();
  const { alpha, beta } = read().domains;
  write({ alpha, beta: { ...beta, gatewayProfileId: "alice", archived: true } });
  expect(await t.check("enroll")).toBeUndefined();
  enrollSession(proof, () => {});
  expect(read().domains.alpha.sessionKeys).toBeUndefined();
  write({ alpha, beta: { type: "dev-project", sessionKeys: [t.ctx.sessionKey] } });
  enrollSession(proof, () => {});
  expect(read().domains.alpha.sessionKeys).toBeUndefined();
  write({ alpha: { ...alpha, sessionKeys: [t.ctx.sessionKey], enabled: false }, beta });
  expect(await t.check("deliver")).toBeUndefined();
  expect(await t.check("enroll")).toBeUndefined();
  expect(() => dailyNoteDirectory(workspace, t.ctx.sessionKey)).toThrow("inactive");
  expect(projectSessionIndex(workspace, "team", ["alpha"]).lookup(t.ctx.sessionKey)).toBeNull();
});

test("only exact persisted external turns with the current personal profile qualify", async () => {
  fixture();
  const { check, runtime, row, ctx } = turn();
  expect(await check("enroll", { currentUserMessageId: "wrong" })).toBeUndefined();
  expect((await check("enroll", { currentUserMessageId: "exact" }))?.profileId).toBe("alice");
  Object.assign(runtime, { version: "other" });
  expect((await check("enroll"))?.profileId).toBe("alice");
  expect(await check("enroll", { currentUserMessageId: "previous:user" })).toBeUndefined();
  expect((await check("enroll", { currentUserMessageId: row.idempotencyKey }))?.profileId).toBe("alice");
  ctx.trigger = "cron";
  expect(await check("enroll", { currentUserMessageId: "exact" })).toBeUndefined();
  for (const alter of [
    (t: any) => t.entry.createdActor.id = "bob",
    (t: any) => t.entry.sessionId = "rotated",
    (t: any) => t.origin.operatorProfileId = "bob",
    (t: any) => t.origin.delegatedCreatorProfileId = "alice",
    (t: any) => t.origin.sessionKey = "other",
    (t: any) => t.ctx.sessionKey = "agent:team:telegram:direct:12",
    (t: any) => t.row.message.provenance.kind = "internal",
    (t: any) => t.row.message.__openclaw.senderIdentity.id = "bob",
    (t: any) => t.row.message.__openclaw.chatSendDelivery.deliver = true,
    (t: any) => t.row.message.__openclaw.chatSendDelivery.originatingChannel = "telegram",
    (t: any) => t.entry.incognito = true,
  ]) {
    const t = turn();
    alter(t);
    expect(await t.check("enroll")).toBeUndefined();
  }
});

test("returning employee resolves just the active turn by key, independent of history size", async () => {
  fixture();
  const { runtime, ctx, entry, row, check, readFacts } = turn();
  enrollSession((await check("enroll"))!, () => {});
  const { runId, sessionId } = ctx;
  const old = { ...row.message, idempotencyKey: "old:user", timestamp: Date.now() - 180 * 86400_000 };
  const response = { role: "assistant", stopReason: "stop", __openclaw: { runId } };
  const event = { success: true, runId, messages: [old, row.message, response] };
  const completed = { ...ctx, completedTurn: { entryId: "final", sessionId }, turnTainted: false };
  const complete = (result = {}, overrides = {}, answer = response) =>
    confirmedProfile(runtime, { ...event, ...result }, { ...completed, ...overrides }, "complete",
      async (target, query) => {
        expect(query).toEqual({ idempotencyKeys: [row.idempotencyKey], activeBranchOnly: true, sourceRunId: runId });
        return { ...await readFacts(target, query), sourceEvents: [{ id: "final", message: answer }] };
      });
  expect((await complete())?.turn).toEqual({ messageId: row.idempotencyKey, message: row.message, response });
  expect(await complete({ messages: [row.message, old, response] })).toBeUndefined();
  expect(await complete({ success: false })).toBeUndefined();
  expect(await complete({}, { turnTainted: true })).toBeUndefined();
  expect(await complete({}, { turnTainted: "unknown" })).toBeUndefined();
  expect(await complete({}, { completedTurn: { entryId: "other", sessionId } })).toBeUndefined();
  expect(await complete({}, { completedTurn: { entryId: "final", sessionId: "other" } })).toBeUndefined();
  expect(await complete({}, {}, { ...response, stopReason: "aborted" })).toBeUndefined();
  expect(await complete({}, {}, { ...response, __openclaw: { runId: "other" } })).toBeUndefined();
  entry.owner = { actor: { type: "human", id: "bob" } };
  expect(await complete()).toBeUndefined();
});

test("a missing active key cannot fall back to another user message", async () => {
  fixture();
  const { runtime, ctx, row } = turn();
  const result = await confirmedProfile(runtime, {}, ctx, "enroll", async () => ({
    messagesByIdempotencyKey: new Map([["previous:user", row.message]]),
  }));
  expect(result).toBeUndefined();
});
