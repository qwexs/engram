import { afterEach, expect, test } from "bun:test";
import { createHash, generateKeyPairSync, randomBytes, randomUUID, sign } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { confirmedProfile, confirmedTopicInput } from "../integrations/profile-session.ts";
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
  write({ alpha: routed(alphaRef), beta: routed(betaRef) });
  return { root, write, read };
}

function turn(id: string, sessionKey = "agent:team:dashboard:" + randomUUID()) {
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

function routedTurn(ref: string) {
  const t = turn("space");
  stamp(t, ref);
  return t;
}

test("signed web turns distinguish speakers in a group or topic and recheck the binding at completion", async () => {
  fixture();
  const previous = process.env.ENGRAM_TOPIC_AUTHORS_FILE;
  const path = join(workspace, "authors.json");
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const actors = { aaaaaaaaaaaaaaaa: "111", bbbbbbbbbbbbbbbb: "222" };
  try {
    for (const sessionKey of ["agent:team:telegram:group:-123", "agent:team:telegram:group:-123:topic:7"]) {
      const { ctx, row, origin, runtime, readFacts } = turn("space", sessionKey);
      const { sessionId } = ctx;
      const text = "The same proposal";
      origin.messageProvider = "webchat";
      for (const [ref, actorId] of Object.entries(actors)) {
        const nonce = randomBytes(12).toString("base64url");
        const payload = JSON.stringify(["atlas:topic-input:v1", ref, nonce, sessionKey, sessionId, text]);
        const runId = "t1." + ref + "." + nonce + "." + sign(null, Buffer.from(payload), privateKey).toString("base64url");
        row.idempotencyKey = row.message.idempotencyKey = runId + ":user";
        const message = Object.assign(row.message, { content: text });
        const response = { role: "assistant", stopReason: "stop", __openclaw: { runId } };
        const check = (purpose: "deliver" | "complete") => confirmedTopicInput(runtime,
          { success: true, runId, messages: [message, response] },
          { ...ctx, runId, channel: "webchat", turnTainted: false, completedTurn: { sessionId, entryId: "final" } }, purpose,
          async (target, query) => ({ ...await readFacts(target, query), sourceEvents: [{ id: "final", message: response }] }));
        writeFileSync(path, JSON.stringify({ [sessionKey]: { profileId: "space", actors,
          publicKey: publicKey.export({ type: "spki", format: "pem" }) } }));
        delete process.env.ENGRAM_TOPIC_AUTHORS_FILE;
        expect(await check("deliver")).toBeUndefined();
        process.env.ENGRAM_TOPIC_AUTHORS_FILE = path;
        expect((await check("deliver"))?.actorId).toBe(actorId);
        expect((await check("complete"))?.actorId).toBe(actorId);
        message.__openclaw.chatSendDelivery.deliver = true;
        expect(await check("deliver")).toBeUndefined();
        message.__openclaw.chatSendDelivery.deliver = false;
        message.content += " changed";
        expect(await check("complete")).toBeUndefined();
        message.content = text;
        writeFileSync(path, "{}");
        expect(await check("complete")).toBeUndefined();
      }
    }
  } finally {
    if (previous === undefined) delete process.env.ENGRAM_TOPIC_AUTHORS_FILE;
    else process.env.ENGRAM_TOPIC_AUTHORS_FILE = previous;
  }
});

test("first and repeated turns share the employee domain without transferring existing claims", async () => {
  const { read, root } = fixture();
  const turns = [routedTurn(alphaRef), routedTurn(betaRef), routedTurn(alphaRef), routedTurn(betaRef)];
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
  const t = routedTurn(alphaRef);
  const proof = (await t.check("enroll"))!;
  expect(() => enrollSession(proof, () => { throw Error("cancel"); })).toThrow("cancel");
  expect(read().domains.alpha.sessionKeys).toBeUndefined();
  const { alpha, beta } = read().domains;
  write({ alpha: { ...alpha, sessionRoute: { sender: "other", ref: alphaRef } }, beta });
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

test("only exact persisted external turns with the current shared sender qualify", async () => {
  fixture();
  const { check, runtime, row, ctx } = routedTurn(alphaRef);
  expect(await check("enroll", { currentUserMessageId: "wrong" })).toBeUndefined();
  expect((await check("enroll", { currentUserMessageId: "exact" }))?.profileId).toBe("space");
  Object.assign(runtime, { version: "other" });
  expect((await check("enroll"))?.profileId).toBe("space");
  expect(await check("enroll", { currentUserMessageId: "previous:user" })).toBeUndefined();
  expect((await check("enroll", { currentUserMessageId: row.idempotencyKey }))?.profileId).toBe("space");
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
    const t = routedTurn(alphaRef);
    alter(t);
    expect(await t.check("enroll")).toBeUndefined();
  }
});

test("returning employee resolves just the active turn by key, independent of history size", async () => {
  fixture();
  const { runtime, ctx, entry, row, check, readFacts } = routedTurn(alphaRef);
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
  const { runtime, ctx, row } = routedTurn(alphaRef);
  const result = await confirmedProfile(runtime, {}, ctx, "enroll", async () => ({
    messagesByIdempotencyKey: new Map([["previous:user", row.message]]),
  }));
  expect(result).toBeUndefined();
});

const alphaRef = "a".repeat(32), betaRef = "b".repeat(32);
const routed = (ref: string) => ({ type: "dev-project", sessionRoute: { sender: "space", ref } });
function stamp(t: ReturnType<typeof turn>, ref: string, sessionId = t.ctx.sessionId) {
  const nonce = "0".repeat(24);
  const check = createHash("sha256").update(JSON.stringify([ref, nonce, t.ctx.sessionKey, sessionId])).digest("hex").slice(0, 32);
  t.ctx.runId = `d1-${ref}-${nonce}-${check}`;
  t.row.idempotencyKey = t.row.message.idempotencyKey = t.ctx.runId + ":user";
}

test("legacy profiles cannot become manual bindings", () => {
  const { write } = fixture();
  const key = turn("alice").ctx.sessionKey;
  write({ alpha: { type: "dev-project", gatewayProfileId: "alice", sessionKeys: [key] } });
  expect(() => projectSessionIndex(workspace, "team", ["alpha"])).toThrow("unsupported personal profile");
});

test("shared sender needs the exact route on enrollment, delivery and completion", async () => {
  const { write, read } = fixture();
  write({ alpha: routed(alphaRef), beta: routed(betaRef) });
  const t = turn("space");
  const complete = () => {
    const { runId, sessionId } = t.ctx;
    const response = { role: "assistant", stopReason: "stop", __openclaw: { runId } };
    return confirmedProfile(t.runtime, { success: true, runId, messages: [t.row.message, response] },
      { ...t.ctx, turnTainted: false, completedTurn: { entryId: "final", sessionId } }, "complete",
      async (target, query) => ({ ...await t.readFacts(target, query), sourceEvents: [{ id: "final", message: response }] }));
  };
  expect(await t.check("enroll")).toBeUndefined();
  stamp(t, "e".repeat(32));
  expect(await t.check("enroll")).toBeUndefined();
  stamp(t, alphaRef, randomUUID());
  expect(await t.check("enroll")).toBeUndefined();
  const other = turn("outside");
  stamp(other, alphaRef);
  expect(await other.check("enroll")).toBeUndefined();
  stamp(t, alphaRef);
  const proof = (await t.check("enroll"))!;
  enrollSession(proof, () => {});
  expect((await t.check("deliver"))?.domainName).toBe("alpha");
  expect((await complete())?.domainName).toBe("alpha");
  stamp(t, betaRef);
  expect(await t.check("deliver")).toBeUndefined();
  expect(await complete()).toBeUndefined();
  stamp(t, alphaRef);
  t.ctx.sessionId = t.entry.sessionId = randomUUID();
  expect(await t.check("deliver")).toBeUndefined();
  expect(await complete()).toBeUndefined();
  stamp(t, alphaRef);
  expect((await t.check("deliver"))?.domainName).toBe("alpha");
  const { alpha, beta } = read().domains;
  write({ alpha: { ...alpha, enabled: false }, beta });
  expect(await t.check("deliver")).toBeUndefined();
  expect(await complete()).toBeUndefined();
  expect(() => dailyNoteDirectory(workspace, t.ctx.sessionKey)).toThrow("inactive");
});

test("shared sender keeps routed sessions out of the static Worker limit", async () => {
  const { write, read } = fixture();
  write({ alpha: routed(alphaRef), beta: routed(betaRef) });
  const turns = Array.from({ length: 25 }, () => turn("space"));
  for (const [i,t] of turns.entries()) {
    stamp(t, i % 2 ? betaRef : alphaRef);
    enrollSession((await t.check("enroll"))!, () => {});
  }
  const load = () => projectSessionIndex(workspace, "team", ["alpha", "beta"]);
  const index = load();
  expect(index.bindings).toEqual([]);
  for (const [i,t] of turns.entries()) {
    expect(index.lookup(t.ctx.sessionKey)?.scopeId).toBe("domain:team:" + (i % 2 ? "beta" : "alpha"));
  }
  const { alpha, beta } = read().domains;
  write({ alpha: { ...alpha, enabled: false }, beta });
  expect(load().lookup(turns[0].ctx.sessionKey)).toBeNull();
  expect(load().lookup(turns[1].ctx.sessionKey)?.scopeId).toBe("domain:team:beta");
});

test("invalid routes and mixed sender assignments fail closed, including archived claims", async () => {
  const { write, read } = fixture();
  const alpha = routed(alphaRef), beta = routed(betaRef);
  for (const invalid of [
    { ...alpha, archived: true }, routed("short"), { ...beta, gatewayProfileId: "bob" },
    { type: "dev-project", gatewayProfileId: "space" },
    { ...beta, sessionRoute: { sender: "gateway-owner", ref: betaRef } },
    { ...beta, sessionKeys: ["agent:team:thread:1"] },
  ]) {
    write({ alpha, beta: invalid });
    expect(() => projectSessionIndex(workspace, "team", ["alpha"])).toThrow();
  }
  write({ alpha, beta });
  const t = turn("space");
  stamp(t, alphaRef);
  const proof = (await t.check("enroll"))!;
  write({ alpha: beta, beta: alpha });
  enrollSession(proof, () => {});
  expect(read().domains.alpha.sessionKeys).toBeUndefined();
});
