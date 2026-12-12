import { verifySourceEffectClosure } from "../memory-observation/source-effect-proof.ts";
import { expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { join, dirname } from "node:path";
import { tmpdir } from "node:os";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { EmployeeBindings } from "./bindings.ts";
import { admitEmployeeTurn } from "./observation.ts";
import { selectedLearnings } from "./memory.ts";
import { searchTerms } from "./host.ts";
import { prepareWorker } from "../../scripts/prepare-employee-workspace.ts";

test("ordinary completed web turns use the shared batch worker and the source chat survives domain routing", async () => {
  const workspace = mkdtempSync(join(tmpdir(),"engram-dashboard-"));
  const repository = join(import.meta.dir,"../..");
  const agentId="drafts", spaceId="sample";
  const db=new EmployeeBindings(workspace,{agentId,spaceId});
  const put=(path:string,data:unknown)=>{
    mkdirSync(dirname(join(workspace,path)),{recursive:true});
    writeFileSync(join(workspace,path),JSON.stringify(data));
  };
  function register(who:string) {
    const sessionId=randomUUID(), sessionKey="agent:drafts:dashboard:"+randomUUID();
    const request={agentId,spaceId,sessionKey,subject:"oidc:"+who.repeat(64),provider:"oidc" as const};
    const domain=db.register({assignedDraftAgentId:agentId,request,
      verifiedSession:{agentId,sessionId,key:sessionKey,runStarted:false,ownerVerified:true}});
    return {agentId,sessionKey,domain,kind:"employee" as const};
  }
  try {
    const a=register("a"), b=register("b"), second=register("a");
    const domains=[a.domain,b.domain];
    const base="memory/agent-drafts/";
    for(const d of domains) for (const dir of ["memory/domains/",base]) mkdirSync(join(workspace,dir,d),{recursive:true});
    put("memory/domains/registry.json",{domains:Object.fromEntries(domains.map(d=>[d,{type:"employee",enabled:true,qmdCollections:[d]}]))});
    put("engram.json",{workspace:{id:agentId},qmd:{localIndex:true,collections:domains}});
    put(".qmd/index.yaml",{collections:Object.fromEntries(domains.map(d=>[d,{path:join(workspace,base,d),pattern:"*.md"}]))});
    put(".qmd/index.sqlite",{});
    const build=await Bun.build({entrypoints:[join(repository,"integrations/openclaw-context-delivery/index.ts")],
      target:"node",format:"esm",external:["openclaw/plugin-sdk/core","openclaw/plugin-sdk/session-transcript-runtime"]});
    const plugin=join(workspace,"index.js");
    writeFileSync(plugin,Buffer.from(await build.outputs[0]!.arrayBuffer()));
    const at=new Date(Date.now()-1200000).toISOString();
    prepareWorker(workspace,join(workspace,"bindings.sqlite"),plugin,"example/text","test",at);
    const text="Обсуждение макетов занимает 30 минут";
    const turn={scope:a,runId:randomUUID(),text,answer:"Согласовали.",completedAt:new Date(Date.now()-600000).toISOString()};
    expect(()=>admitEmployeeTurn(workspace,{...turn,scope:{...a,domain:b.domain}})).toThrow();
    expect(admitEmployeeTurn(workspace,turn)).toBe("admitted");
    expect(admitEmployeeTurn(workspace,turn)).toBe("duplicate");
    const bin=join(workspace,"bin");
    mkdirSync(bin);
    writeFileSync(join(bin,"openclaw"),`#!${process.execPath}
if(process.argv[process.argv.indexOf("--thinking")+1]!=="medium") process.exit(1);
const [source]=JSON.parse(process.argv.at(-1)).task.sources;
const traceId=source.sourceRef.traceId;
const output={schema:"engram.memory-batch-shadow-output.v1",groups:[{groupId:"one",decision:"write",sourceRefs:[traceId],
  assertions:[{section:"decisions",text:${JSON.stringify(text)},actorRef:"user",outcomeStatus:"decided",confidence:1,
    reasonCodes:["explicit_decision"],citations:[{traceId,evidenceRef:source.evidenceRefs[0]}]}]}]};
console.log(JSON.stringify({ok:true,capability:"model.run",transport:"gateway",provider:"example",model:"text",attempts:[],outputs:[{text:JSON.stringify(output),mediaUrl:null}]}));`,{mode:0o755});
    writeFileSync(join(bin,"qmd"),"#!/bin/sh\ntest \"$1\" = update\n",{mode:0o755});
    const run=()=>{
      const child=Bun.spawnSync([process.execPath,"--no-env-file",join(repository,"scripts/memory-observation-batch-worker.ts"),"--workspace",workspace],
        {cwd:repository,env:{...process.env,PATH:bin+":"+process.env.PATH}});
      expect(child.exitCode,child.stderr.toString()+child.stdout.toString().slice(0,800)).toBe(0);
      return JSON.parse(child.stdout.toString());
    };
    const report=run();
    expect(report.apply.status).toBe("applied");
    expect(report.apply.receipt.scope.runtimeSessionKey).toBe(a.sessionKey);
    const dir=join(workspace,base,second.domain);
    const marker=".pending-2026-01-02-"+randomUUID();
    writeFileSync(join(dir,marker),"");
    writeFileSync(join(bin,"qmd"),"#!/bin/sh\nexit 1\n");
    expect(run).toThrow();
    expect(readdirSync(dir)).toContain(marker);
    writeFileSync(join(bin,"qmd"),"#!/bin/sh\ntest \"$1\" = update\n");
    run();
    expect(readdirSync(dir)).not.toContain(marker);
    const proof=verifySourceEffectClosure(workspace,{traceId:report.apply.receipt.traceId});
    expect(proof.closed,proof.reason).toBe(true);
    expect(readdirSync(join(workspace,base,b.domain))).toEqual([]);
    const file=readdirSync(dir).find(f=>f.endsWith(".md"))!;
    expect(readFileSync(join(dir,file),"utf8").split(text)).toHaveLength(2);
    expect(selectedLearnings(dir,searchTerms("Сколько времени занимает обсуждение макетов?"),[{file}])).toEqual(["- Слова пользователя: «"+text+"»"]);
  } finally {db.close();rmSync(workspace,{recursive:true,force:true});}
});
