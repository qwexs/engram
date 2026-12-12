import { expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { PersonalStore, InvalidBinding } from "./store.ts";
import { TurnInputs, serve } from "./service.ts";

const assignment = { spaceId: "company", agentId: "drafts" };
const fixture = (who: string) => {
  const request = { ...assignment, provider: "oidc" as const, subject: "oidc:" + who.repeat(64),
    sessionKey: "agent:drafts:dashboard:" + randomUUID() };
  const ctx = { ...request, sessionId: randomUUID() };
  return { ctx, input: { request, assignedDraftAgentId: "drafts", verifiedSession: {
    ownerVerified: true as const, runStarted: false as const, key: request.sessionKey,
    agentId: "drafts", sessionId: ctx.sessionId } } };
};

test("two employees share one agent, never a note, even on exact search after a restart", () => {
  const dir = mkdtempSync(join(tmpdir(), "web-scope-"));
  let db = new PersonalStore(dir, assignment);
  try {
    const [a, b, aa, bb] = ["a","b","a","b"].map(fixture);
    for (const chat of [a, b, aa, bb]) {
      expect(db.register(chat.input)).toEqual(db.register(chat.input));
      expect(db.status(chat.ctx).bootstrapAllowed).toBe(true);
    }
    const inputs = new TurnInputs();
    const turn = { runId: randomUUID(), text: "Запомни: орхидея" };
    const source = { ...a.ctx, trigger: "user", runId: turn.runId };
    inputs.stage(a.ctx, turn);
    for (let i=0; i<2; i++) inputs.prepare(db, source);
    expect(() => db.remember(a.ctx, turn.runId + ":user", "changed")).toThrow(InvalidBinding);
    inputs.finish(source);
    expect(inputs.prepare(db, source)).toBeUndefined();
    db.remember(b.ctx, "native-id", "василёк");
    for (let i=0; i<6; i++) db.remember(a.ctx, String(i), "новая запись " + i);
    db.close();
    db = new PersonalStore(dir, assignment);
    expect(db.search(aa.ctx, "орхидея")).toContain("орхидея");
    expect(db.search(aa.ctx, "василёк")).not.toContain("василёк");
    expect(db.search(bb.ctx, "орхидея")).toEqual(["василёк"]);
    const otherTurn = { runId: randomUUID(), text: "орхидея" };
    inputs.stage(bb.ctx, otherTurn);
    expect(inputs.prepare(db, { ...bb.ctx, trigger: "user", runId: otherTurn.runId })?.prependContext)
      .not.toContain("орхидея");
    inputs.clear();
    expect(() => db.status({ ...a.ctx, subject: b.ctx.subject })).toThrow(InvalidBinding);
    expect(() => db.register({ ...a.input, request: { ...a.input.request, subject: b.ctx.subject } })).toThrow(InvalidBinding);
    expect(() => db.register({ ...a.input, verifiedSession: { ...a.input.verifiedSession, sessionId: randomUUID() } })).toThrow(InvalidBinding);
    expect(() => db.search({ ...a.ctx, sessionId: b.ctx.sessionId }, "*")).toThrow(InvalidBinding);
  } finally { db.close(); rmSync(dir, {recursive:true}); }
});

test("wrong assignments and non-user turns cannot authorize or seed a domain", () => {
  const dir = mkdtempSync(join(tmpdir(), "web-negative-"));
  const db = new PersonalStore(dir, assignment);
  try {
    const { ctx, input } = fixture("a");
    for (const change of [{ spaceId: "other" }, { subject: "name" }, { agentId: "other" },
        { sessionKey: "agent:drafts:telegram:direct:12" }, { domain: "chosen" }]) {
      expect(() => db.register({ ...input, request: { ...input.request, ...change } })).toThrow(InvalidBinding);
    }
    expect(() => db.status(ctx)).toThrow(InvalidBinding);
    expect(() => db.register({ ...input, verifiedSession: { ...input.verifiedSession, runStarted: true } } as any)).toThrow(InvalidBinding);
    db.register(input);
    const inputs = new TurnInputs();
    const turn = { text: "Remember: hidden", runId: randomUUID() };
    inputs.stage(ctx, turn);
    const source = { ...ctx, runId: turn.runId };
    expect(() => inputs.stage(ctx, { ...turn, text: "altered" })).toThrow(InvalidBinding);
    expect(inputs.prepare(db, { ...source, trigger: "cron" })).toBeUndefined();
    expect(inputs.prepare(db, { ...source, trigger: "user", inputProvenance: {kind:"inter_session"} })).toBeUndefined();
    expect(inputs.prepare(db, { ...source, sessionId: randomUUID() })).toBeUndefined();
    expect(inputs.prepare(db, { ...source, runId: randomUUID() })).toBeUndefined();
    inputs.clear();
    expect(db.search(ctx, "hidden")).toEqual([]);
  } finally { db.close(); rmSync(dir, {recursive:true}); }
});

test("private socket exposes only registration and exact status", async () => {
  const directory = mkdtempSync(join(tmpdir(), "web-service-"));
  const db = new PersonalStore(directory, assignment);
  const unix = join(directory, "memory.sock");
  const post = (name:string, body:unknown) => Bun.fetch("http://localhost/v1/"+name, {
    unix, method:"POST", headers:{"content-type":"application/json"}, body: JSON.stringify(body),
  });
  const inputs = new TurnInputs();
  const stop = await serve({ ...assignment, directory, clientGid: process.getgid!() }, db, inputs);
  try {
    const { ctx, input } = fixture("a");
    expect(await (await post("status",ctx)).json()).toMatchObject({state:"conflict", bootstrapAllowed:false});
    expect(await (await post("register",input)).json()).toEqual(await (await post("status",ctx)).json());
    expect(await (await post("status",ctx)).json()).toEqual({sessionKey:ctx.sessionKey,
      sessionId:ctx.sessionId, state:"ready", bootstrapAllowed:true});
    const turn = { runId:randomUUID(), text:"Remember: blue" };
    expect(await (await post("status",{...ctx,turn})).json()).toMatchObject({runId:turn.runId});
    expect(db.search(ctx, "blue")).toEqual([]);
    expect(inputs.prepare(db, {...ctx, runId:turn.runId})?.prependContext).toContain("blue");
    inputs.clear();
    expect((await post("search",ctx)).status).toBe(400);
  } finally { await stop(); db.close(); rmSync(directory, {recursive:true}); }
});
