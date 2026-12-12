import { expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { PersonalStore, InvalidBinding } from "./store.ts";
import { TurnInputs, serve, registerPersonal } from "./service.ts";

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
    expect(db.search(aa.ctx, "орхидея")).toEqual(["новая запись 5", "новая запись 4", "новая запись 3", "орхидея"]);
    expect(db.search(aa.ctx, "запись", false)).toEqual(["новая запись 5", "новая запись 4", "новая запись 3", "новая запись 2"]);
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

test("the sole search tool requires a current, prepared invocation and cannot select another domain", async () => {
  const directory = mkdtempSync(join(tmpdir(), "web-tool-"));
  const config = { ...assignment, directory, clientGid: process.getgid!() };
  const hooks: Record<string, Function> = {};
  const name = "engram_personal_search";
  let tool: any, service: any;
  const agent = { workspace: directory, tools: { allow: [name, "read"] } };
  const settings = { agents: { entries: { drafts: agent } }, plugins: { entries: {
    "engram-context-delivery": { hooks: { allowConversationAccess: true, allowPromptInjection: true } }
  } } };
  registerPersonal({
    runtime: { config: { current: () => settings } },
    registerService(s: unknown) { service = s; },
    registerTool(t: unknown) { tool = t; },
    on(k: string, f: Function) { hooks[k] = f; },
  }, config);
  const post = async (path:string, data:unknown) => {
    const response = await Bun.fetch("http://localhost/v1/" + path, { unix: join(directory, "memory.sock"),
      method:"POST", headers:{"content-type":"application/json"}, body: JSON.stringify(data) });
    expect(await response.json()).toMatchObject({state:"ready"});
  };
  try {
    await expect(service.start()).rejects.toThrow("search-only");
    agent.tools.allow = [name];
    await service.start();
    const [a,b] = [fixture("a"),fixture("b")];
    const run = async (chat:typeof a,text:string) => {
      const turn = {runId:randomUUID(),text};
      await post("register",chat.input);
      await post("status",{...chat.ctx,turn});
      const ctx = {...chat.ctx,runId:turn.runId,toolCallId:randomUUID(),assertInvocationCurrent(){}};
      expect(hooks.before_tool_call({toolName:name},ctx).block).toBe(true);
      expect(hooks.before_prompt_build({},ctx).toolsAllow).toEqual([name]);
      expect(hooks.before_tool_call({toolName:"read"},ctx).block).toBe(true);
      return ctx;
    };
    const ca = await run(a, "Remember: mint");
    const cb = await run(b, "Remember: lemon");
    const search = tool.create(ca);
    const execute = (q: string) => search.execute(ca.toolCallId,{query:q});
    expect(tool.create({...ca,agentId:"other"})).toBeNull();
    expect(hooks.before_tool_call({toolName:"tool_search"},ca)).toBeUndefined();
    expect(hooks.before_tool_call({toolName:"tool_search"},{...ca,runId:randomUUID()}).block).toBe(true);
    for (const toolName of ["tool_describe", "dispatch_action"]) {
      expect(hooks.before_tool_call({toolName,params:{id:name}},ca)).toBeUndefined();
      expect(hooks.before_tool_call({toolName,params:{id:"read"}},ca).block).toBe(true);
      expect(hooks.before_tool_call({toolName,params:{id:name,tool:"read"}},ca).block).toBe(true);
    }
    expect(hooks.before_tool_call({toolName:"dispatch_action",params:{
      id:"openclaw:engram-context-delivery:"+name,args:{query:"mint"}
    }},ca)).toBeUndefined();
    await expect(execute("mint")).rejects.toThrow(InvalidBinding);
    hooks.before_tool_call({toolName:name},ca);
    expect((await execute("mint")).content[0].text).toBe('["mint"]');
    hooks.before_tool_call({toolName:name},ca);
    expect((await execute("lemon")).content[0].text).toBe('[]');
    hooks.before_tool_call({toolName:name},cb);
    await expect(search.execute(cb.toolCallId,{query:"lemon"})).rejects.toThrow(InvalidBinding);
    hooks.before_tool_call({toolName:name},ca);
    hooks.agent_end({},ca);
    await expect(execute("mint")).rejects.toThrow(InvalidBinding);
  } finally { await service.stop(); rmSync(directory,{recursive:true,force:true}); }
});
