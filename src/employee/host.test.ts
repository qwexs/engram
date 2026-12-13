import { expect, test } from "bun:test";
import { createHash, randomUUID } from "node:crypto";
import { readdirSync, unlinkSync, mkdtempSync, rmSync, readFileSync, mkdirSync, writeFileSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { explicitNote, isolatedTools, registerEmployeeHost, searchTerms } from "./host.ts";
import { EmployeeBindings } from "./bindings.ts";
import { checkWorkspace, selectedLearnings } from "./memory.ts";

const config = { spaceId: "company", agentId: "drafts" };
const fixture = (who: string) => {
  const request = { ...config, provider: "oidc" as const, subject: "oidc:" + who.repeat(64),
    sessionKey: "agent:drafts:dashboard:" + randomUUID() };
  const ctx = { ...request, sessionId: randomUUID() };
  return { ctx, input: { request, assignedDraftAgentId: "drafts", verifiedSession: {
    ownerVerified: true as const, runStarted: false as const, key: request.sessionKey,
    agentId: "drafts", sessionId: ctx.sessionId } } };
};

test("personal notes are explicit, bounded and never silently truncated", () => {
  expect(explicitNote("Запомни: орхидея")).toBe("орхидея");
  expect(explicitNote("Запомни как пример")).toBeUndefined();
  for (const ambiguous of ["", "один\nдва", "факт. Ответь коротко.", "x".repeat(2049), "--session", "<!-- receipt -->"])
    expect(explicitNote("Запомни: " + ambiguous)).toBe("");
  expect(searchTerms("Какое моё последнее кодовое слово?")).toBe("кодовое слово");
  expect(searchTerms("Вспомни код 42")).toBe("код 42");
  expect(searchTerms("Какое моё учебное кодовое слово?")).toBe("учебное кодовое слово");
});

test("domain follows the employee across sessions and restarts, not chat names", () => {
  const dir = mkdtempSync(join(tmpdir(), "assignment-"));
  let db = new EmployeeBindings(dir, config);
  try {
    const [a, b, aa, bb] = ["a","b","a","b"].map(fixture);
    for (const f of [a,b,aa,bb]) expect(db.register(f.input)).toEqual(db.register(f.input));
    db.close();
    db = new EmployeeBindings(dir, config);
    expect(db.verify(a.ctx)).toEqual(db.verify(aa.ctx));
    expect(db.verify(b.ctx)).toEqual(db.verify(bb.ctx));
    expect(db.verify(b.ctx)).not.toEqual(db.verify(a.ctx));
    expect(() => db.verify({...a.ctx,sessionId:aa.ctx.sessionId})).toThrow();
    expect(() => db.register({...a.input,request:{...a.input.request,subject:b.ctx.subject}})).toThrow();
    expect(() => db.register({...a.input,verifiedSession:{...a.input.verifiedSession,runStarted:true}})).toThrow();
    expect(() => db.verify({...a.ctx,spaceId:"other"})).toThrow();
  } finally { db.close(); rmSync(dir,{recursive:true,force:true}); }
});

test("dedicated employee agent permits no extra tools or provider overrides", () => {
  expect(isolatedTools({deny:["*"]})).toBe(true);
  expect(isolatedTools({profile:"full",allow:["session_status"]})).toBe(true);
  for (const policy of [undefined, {}, {allow:[]}, {allow:["exec"]}, {allow:["session_status","read"]},
    {allow:["session_status"], alsoAllow:["exec"]}, {deny:["*"],byProvider:{}}]) {
    expect(isolatedTools(policy)).toBe(false);
  }
});

test("personal admission works without QMD; prompt delivery cannot capture, replay or switch an employee", async () => {
  const directory = mkdtempSync(join(tmpdir(), "admission-"));
  const cfg = {...config, directory, clientGid:process.getgid!(), root:directory, bun:process.execPath};
  const hooks:Record<string, Function>={};
  let service:any;
  const actions:string[]=[];
  const attempts:string[]=[];
  const entry={workspace:directory,tools:{deny:["*"]}};
  const grants = { allowPromptModification: true, allowConversationAccess: true };
  const deliver=registerEmployeeHost({
    runtime:{config:{current:()=>({agents:{entries:{drafts:entry}},plugins:{
      entries:{"engram-context-delivery":{hooks:grants}},
    }})}},
    registerService(s:unknown){ service=s; },
    on(k:string,f:Function){ hooks[k]=f; },
  },cfg,async (_cfg,_workspace,r)=>{
    if (r.action==="observe") {
      expect(r.text).toBe("Решили перенести планёрку на утро");
      expect(r.answer).toBe("OK");
      attempts.push(r.completedAt);
      if (attempts.length===1) throw Error("acknowledgement lost");
    }
    actions.push(r.action);
    return r.action==="capture" ? "saved" : "domain";
  });
  const post=async(path:string,body:unknown)=>{
    const res=await fetch("http://localhost/v1/"+path,{unix:directory+"/memory.sock",method:"POST",
      body:JSON.stringify(body),headers:{"Content-Type":"application/json"}});
    return {code:res.status,...await res.json() as any};
  };
  try {
    grants.allowConversationAccess = false;
    await expect(service.start()).rejects.toThrow("Expected dedicated employee");
    grants.allowConversationAccess = true;
    await service.start();
    const a=fixture("a");
    expect(hooks.before_tool_call({toolName:"session_status"},a.ctx).block).toBe(true);
    expect(hooks.before_tool_call({}, {sessionKey:a.ctx.sessionKey}).block).toBe(true);
    expect(hooks.before_tool_call({}, {agentId:"other",sessionKey:"agent:other:main"})).toBeUndefined();
    expect((await post("register",a.input)).code).toBe(503);
    const name="employee-"+createHash("sha256").update(JSON.stringify([config.spaceId,"oidc",a.ctx.subject])).digest("hex");
    mkdirSync(join(directory,"memory/domains",name),{recursive:true});
    writeFileSync(join(directory,"memory/domains/registry.json"),JSON.stringify({domains:{[name]:{type:"employee",enabled:true,qmdCollections:[name]}}}));
    expect((await post("status",a.ctx)).state).toBe("conflict");
    expect((await post("register",a.input)).state).toBe("ready");
    const turn={runId:randomUUID(),text:"Запомни: факт"};
    expect((await post("status",{...a.ctx,turn})).runId).toBe(turn.runId);
    expect((await post("status",{...a.ctx,turn:{...turn,text:"replacement"}})).state).toBe("conflict");
    const ctx={...a.ctx,runId:turn.runId,workspaceDir:directory,trigger:"user"};
    expect(actions).toEqual([]);
    for(const bad of [{trigger:"cron"},{runId:randomUUID()},{sessionId:randomUUID()},{workspaceDir:"/other"}]){
      await hooks.agent_turn_prepare({},{...ctx,...bad});
      expect((await deliver({...ctx,...bad})).prependContext).toContain("unavailable");
    }
    expect(actions).toEqual([]);
    expect((await deliver(ctx)).prependContext).toContain("unconfirmed");
    await Promise.all([1,2].map(()=>hooks.agent_turn_prepare({},ctx)));
    expect((await deliver(ctx)).prependContext).toContain("saved");
    expect(actions).toEqual(["recall","capture","recall"]);
    mkdirSync(join(directory,"memory-state/memory-observation"),{recursive:true});
    const profile=join(directory,"memory-state/memory-observation/projection.json");
    const messages=[{role:"user",content:turn.text},{role:"assistant",content:"OK"}];
    await hooks.agent_end({success:true,messages},ctx);
    expect(actions).not.toContain("observe");
    for(const scenario of ["failed","stale","unprepared","disabled","tool","another-user","custom","success"]) {
      writeFileSync(profile,JSON.stringify({enabled:scenario!=="disabled",employeeBindings:join(directory,"private/bindings.sqlite")}));
      const success=scenario!=="failed";
      const question={runId:randomUUID(),text:"Решили перенести планёрку на утро"};
      await post("status",{...a.ctx,turn:question});
      messages[0]!.content=scenario==="stale" ? "previous question" : question.text;
      const run={...ctx,runId:question.runId};
      if(scenario!=="unprepared") await hooks.agent_turn_prepare({},run);
      const between = scenario === "custom" ? [{role:"custom",content:"internal context"}]
        : scenario === "tool" ? [{role:"tool",content:"result"}]
        : scenario === "another-user" ? [{role:"user", content:"unrelated"}, {role:"custom",content:question.text}]
        : [];
      const snapshot = [messages[0], ...between, messages[1]];
      await hooks.agent_end({success,messages:snapshot},{...run,workspaceDir:undefined});
      await hooks.agent_end({success,messages},run);
    }
    expect(actions.filter(a=>a==="observe")).toHaveLength(2);
    expect(attempts).toHaveLength(3);
    expect(attempts[1]).toBe(attempts[0]);
    expect((await deliver(ctx)).prependContext).toContain("unavailable");
  } finally { await service.stop(); rmSync(directory,{recursive:true,force:true}); }
});

test("workspace preflight rejects a redirected or archived employee collection", () => {
  const workspace=mkdtempSync(join(tmpdir(),"employee-root-"));
  const domain="employee-"+"a".repeat(64);
  const scope={kind:"employee" as const,domain,sessionKey:fixture("a").ctx.sessionKey,agentId:"drafts"};
  const root=join(workspace,"memory/agent-drafts",domain);
  const dir=join(workspace,"memory/domains",domain);
  const qmd=join(workspace,".qmd");
  try{
    for(const d of [dir,root,qmd]) mkdirSync(d,{recursive:true});
    for(const name of ["agents","status","decisions","changelog"]) writeFileSync(join(dir,name+".md"),"");
    const save=(archived:boolean)=>writeFileSync(join(workspace,"memory/domains/registry.json"),
      JSON.stringify({domains:{[domain]:{type:"employee",enabled:true,archived,qmdCollections:[domain]}}}));
    save(false);
    writeFileSync(join(workspace,"engram.json"),JSON.stringify({workspace:{id:"drafts"},qmd:{localIndex:true,collections:[domain]}}));
    writeFileSync(join(qmd,"index.yaml"),JSON.stringify({collections:{[domain]:{path:root,pattern:"*.md"}}}));
    expect(()=>checkWorkspace(workspace,scope)).toThrow();
    writeFileSync(join(qmd,"index.sqlite"),"");
    expect(checkWorkspace(workspace,scope)).toContain("Domain: "+domain);
    const other="employee-"+"b".repeat(64);
    writeFileSync(join(workspace,"engram.json"),JSON.stringify({workspace:{id:"drafts"},qmd:{localIndex:true,collections:[domain,other]}}));
    writeFileSync(join(qmd,"index.yaml"),JSON.stringify({collections:{[domain]:{path:root,pattern:"*.md"},[other]:{path:join(workspace,"missing"),pattern:"*.md"}}}));
    expect(checkWorkspace(workspace,scope)).toContain("Domain: "+domain);
    unlinkSync(join(qmd,"index.sqlite"));
    symlinkSync(join(dir,"agents.md"),join(qmd,"index.sqlite"));
    expect(()=>checkWorkspace(workspace,scope)).toThrow();
    unlinkSync(join(qmd,"index.sqlite"));
    writeFileSync(join(qmd,"index.sqlite"),"");
    save(true);
    expect(()=>checkWorkspace(workspace,scope)).toThrow();
    save(false);
    symlinkSync(join(dir,"agents.md"),join(root,"shadow.md"));
    expect(()=>checkWorkspace(workspace,scope)).toThrow();
  }finally{rmSync(workspace,{recursive:true,force:true});}
});

test("daily writer deduplicates the actual source run under its lock", () => {
  const workspace=mkdtempSync(join(tmpdir(),"employee-write-"));
  const run=randomUUID();
  const write=(text:string)=>Bun.spawnSync([process.execPath,"--no-env-file",join(import.meta.dir,"../../scripts/daily-note-append.js"),
    "--workspace",workspace,"--agent-id","drafts","--session","employee-"+"a".repeat(64),"--section","learnings","--text",text,"--source-run",run]);
  try{
    expect(write("cobalt").exitCode).toBe(0);
    const repeated=write("cobalt");
    expect(repeated.exitCode).toBe(0);
    expect(write("other").exitCode).not.toBe(0);
    const path=JSON.parse(repeated.stdout.toString()).file;
    expect(readdirSync(join(path,"..")).filter(name=>name.endsWith(run))).toHaveLength(1);
    expect(readFileSync(path,"utf8").match(/cobalt/g)).toHaveLength(1);
  }finally{rmSync(workspace,{recursive:true,force:true});}
});

test("one QMD hit delivers the latest matching correction and excludes unrelated records", () => {
  const dir=mkdtempSync(join(tmpdir(),"employee-records-"));
  try {
    const day="2026-01-01.md";
    writeFileSync(join(dir,day),"## Learnings\n### 01\n- код 42\n### 02\n- другое\n### 03\n- код 45\n## Next\n- код 50");
    writeFileSync(join(dir,"2026-01-02.md"),"## Learnings\n### 04\n- код 77\n### 05\n- код 420");
    const hits=[{file:"qmd://example/"+day},{file:"qmd://example/2026-01-02.md"}];
    expect(selectedLearnings(dir,"код",hits)[0]).toBe("### 05\n- код 420");
    expect(selectedLearnings(dir,"код 42",hits)).toEqual(["### 01\n- код 42"]);
    expect(selectedLearnings(dir,"код",[])).toEqual([]);
    expect(selectedLearnings(dir,"код",[{file:"qmd://example/"+day}])).toEqual(["### 03\n- код 45","### 01\n- код 42"]);
  } finally { rmSync(dir,{recursive:true,force:true}); }
});
