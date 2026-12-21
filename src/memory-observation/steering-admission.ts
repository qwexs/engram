import {createHash} from "node:crypto";
import {spawnSync} from "node:child_process";
import {readFileSync,writeFileSync,renameSync,existsSync} from "node:fs";
import {join} from "node:path";
import {AdmissionStore,type AdmissionCheckpointV1 as CP} from "./admission-store.ts";
import {deriveTraceId,MemoryObservationLedger,sha256,sanitizeEvidence,inspectMemoryObservationAdmission,type TrustedCompletedTurn,type JsonValue} from "./ledger.ts";
import {RUNTIME_AUTHORITY,RUNTIME_POLICY,RUNTIME_REGISTRY} from "./runtime-authority.ts";
import {resolveMemoryObservationProjection,memoryObservationBinding} from "./projection.ts";

const digest=(v:unknown)=>sha256(v as JsonValue);
export function verifySteering(cp:CP,parent:CP,completion:any,entries:any[]){
 const users=entries.filter(e=>e.source===cp.sourceTurnId);
 const finals=entries.filter(e=>e.final===parent.runId);
 const u=users[0],f=finals[0];
 return users.length===1 && finals.length===1 && !!cp.sourceText && !!cp.sourceTurnId
  && cp.runId===null && (!cp.steerTargetRunId||cp.steerTargetRunId===parent.runId)
  && cp.actorId===parent.actorId && cp.bindingFingerprint===parent.bindingFingerprint
  && digest(cp.scope)===digest(parent.scope) && parent.stage==="ledger_admitted" && !!parent.runId
  && completion?.kind==="native_run_terminal" && completion.sourceTurnId===parent.sourceTurnId
  && completion.runId===parent.runId && completion.entryId===f.entryId && f.ok===true
  && u.run===undefined && u.target===parent.runId && u.actor===cp.actorId && u.owner===true
  && u.channel==="telegram" && u.thread===null && u.messageId===cp.inboundMessageId && u.reply===cp.replyToId
  && u.hash===createHash("sha256").update(cp.sourceText).digest("hex")
  && !!u.entryId && !!f.entryId && f.entryId!==u.entryId && Number.isSafeInteger(u.seq) && Number.isSafeInteger(f.seq)
  && u.seq>=0 && u.seq<f.seq && Number.isSafeInteger(u.time) && Number.isSafeInteger(f.time)
  && u.time>=Date.parse(parent.createdAt)-60000 && u.time<=f.time && f.time<=Date.now();
}

// Only owner-direct sources. No synthetic run, no sharing the parent's assistant text.
export function recoverSteering(workspace:string,sessionKey:string,apply=false){
 const workspaceId="main";
 const owner=/^agent:main:telegram:direct:(\d+)$/.exec(sessionKey)?.[1];
 const config=()=>resolveMemoryObservationProjection({workspace,workspaceId});
 const p=config(),b=memoryObservationBinding(p,sessionKey);
 if(JSON.parse(readFileSync(join(workspace,"engram.json"),"utf8")).workspace.id!==workspaceId||!owner||!p.enabled||p.mode!=="canary"||!b?.requireOwner||!b.allowedChannels.includes("telegram")
  ||p.captureOwnership?.owner!=="observer"||Date.parse(p.captureOwnership.effectiveAfter)>Date.now()
  ||p.evaluation?.mode!=="batch-cron"||p.evaluation.batch?.sourcePolicyDigest!==digest(RUNTIME_POLICY))throw Error("scope");
 const fingerprint=digest({workspaceId,scopeClass:b.scopeClass,scopeId:b.scopeId,requireOwner:true,allowedChannels:[...b.allowedChannels].sort()});
 const store=new AdmissionStore(workspace,RUNTIME_AUTHORITY);
 const rows=store.findOpenBySession(sessionKey,["persisted","run_attached","completion_observed","ledger_admitted"])
  .filter(c=>c.bindingFingerprint===fingerprint&&c.actorId===owner&&c.channel==="telegram"&&c.scope.workspaceId===workspaceId
   &&c.scope.scopeClass===b.scopeClass&&c.scope.scopeId===b.scopeId&&Date.parse(c.expiresAt)>Date.now());
 const candidates=rows.filter(c=>c.sourceText&&c.sourceTurnId&&!c.runId&&c.stage!=="ledger_admitted"&&
  (c.stage==="persisted"||c.steerTargetRunId)&&Date.now()-Date.parse(c.createdAt)>600000);
 const parents=rows.filter(c=>c.runId&&c.sessionId&&c.stage==="ledger_admitted"&&candidates.some(x=>x.createdAt>=c.createdAt&&x.createdAt<=c.updatedAt));
 const pending=candidates.filter(x=>parents.some(c=>x.createdAt>=c.createdAt&&x.createdAt<=c.updatedAt));
 if(!parents.length||!pending.length)return [];
 const sessions=new Set(parents.map(c=>c.sessionId));
 if(sessions.size!==1||pending.length>64)throw Error("ambiguous_session");
 const sessionId=parents[0]!.sessionId!;
 const pos=join(store.root,"steering-"+digest([sessionKey,sessionId]).slice(7)+".json");
 const saved=existsSync(pos)?JSON.parse(readFileSync(pos,"utf8")):undefined;
 const start=saved?.cursor;
 if(saved && saved.digest!==digest([sessionKey,sessionId,start]))throw Error("invalid_cursor");
 const host=Bun.which("openclaw");if(!host)throw Error("host");
 const r=spawnSync("node",[join(import.meta.dir,"../../scripts/steering-proof.mjs"),host],{encoding:"utf8",timeout:60000,
  input:JSON.stringify({sessionId,sessionKey,start,ids:pending.map(c=>c.sourceTurnId),runs:parents.map(c=>c.runId)})});
 if(r.status!==0)throw Error("incomplete_history");
 const proof=JSON.parse(r.stdout);
 const ledger=new MemoryObservationLedger({workspace,workspaceId,exactSessionKeys:[sessionKey],producerRegistry:RUNTIME_REGISTRY,authorityPolicy:RUNTIME_POLICY,
 limits:{evidenceTtlMs:p.limits.evidenceTtlHours*3600000,maxJobs:p.limits.maxJobs,maxBytes:p.limits.maxBytes,maxQueueAgeMs:p.limits.maxQueueAgeHours*3600000,maxAttempts:p.limits.maxAttempts,claimTtlMs:p.limits.claimTtlSeconds*1000,maxInferenceCalls:0}});
 const results=[];
 for(const cp of pending){
  const u=proof.entries.find((x:any)=>x.source===cp.sourceTurnId);
  const owners=parents.filter(c=>c.runId===u?.target);
  if(owners.length!==1||cp.createdAt<owners[0]!.createdAt||cp.createdAt>owners[0]!.updatedAt||cp.sessionId&&cp.sessionId!==sessionId)continue;
  const parent=owners[0]!;
  const trace=deriveTraceId(workspaceId,sessionKey,parent.sourceTurnId!);
  const {envelope,evidence}=ledger.readEvaluationEvidence(trace);
  const completion=(evidence.payload as any).completion;
  if(!verifySteering(cp,parent,completion,proof.entries)||digest(envelope.scope)!==digest(cp.scope))continue;
  const payload=sanitizeEvidence({source:{role:"user",text:cp.sourceText,messageId:cp.inboundMessageId,actorId:cp.actorId,attribution:"speaker-only",
    ...(cp.replyToId?{replyToMessageId:cp.replyToId}:{})},outcome:{role:"assistant",text:"",status:"unknown",reasonCode:"assistant_text_unavailable"},
    steering:{targetRunId:parent.runId,parentTraceId:trace,sourceEntryId:u.entryId,terminalEntryId:completion.entryId}} as JsonValue);
  const source:TrustedCompletedTurn={sourceTurnId:cp.sourceTurnId!,scope:cp.scope,sourceCompletedAt:envelope.sourceCompletedAt,authority:RUNTIME_AUTHORITY,
    evidenceRefs:[{kind:"source-turn",ref:cp.sourceTurnId!,digest:digest(payload)}],redactedEvidence:payload,
    trustedInputs:["completed-source-turn","runtime-session-key","workspace-binding","source-completion-time"]};
  if(!cp.steerTargetRunId&&inspectMemoryObservationAdmission(workspace,source)!=="absent")throw Error("prior_admission");
  const id=cp.candidateId;
  if(apply)store.withRunDisposition(parent.runId!,()=>{
   const now=new Date();
   if(digest(config())!==digest(p)||store.readCheckpoint(parent.candidateId)?.checkpointDigest!==parent.checkpointDigest)throw Error("binding_changed");
   const bound=cp.steerTargetRunId?cp:store.confirmSteeringTarget(id,cp.checkpointDigest,parent.runId!,now);
   store.withCandidateDisposition(id,()=>{
    if(store.readCheckpoint(id)?.checkpointDigest!==bound.checkpointDigest||Date.parse(cp.expiresAt)<=now.getTime()||store.readGapReceiptForCandidate(id))throw Error("changed");
    const advance=(stage:CP["stage"])=>{
     const {schema,candidateId,createdAt,updatedAt,expiresAt,checkpointDigest,...fields}=bound;
     store.recordCheckpoint({...fields,stage,sourceText:stage==="ledger_admitted"?null:bound.sourceText,now});
    };
    if(bound.stage==="persisted")advance("run_attached");
    if(store.readCheckpoint(id)?.stage==="run_attached")advance("completion_observed");
    ledger.admit(source,now);
    if(inspectMemoryObservationAdmission(workspace,source)!=="admitted")throw Error("missing_admission");
    advance("ledger_admitted");
   });
  });
  results.push(cp.inboundMessageId);
 }
 if(apply&&results.length===pending.length&&proof.start){
  const tmp=pos+"."+process.pid;writeFileSync(tmp,JSON.stringify({cursor:proof.start,digest:digest([sessionKey,sessionId,proof.start])}),{mode:0o600});renameSync(tmp,pos);
 }
 return results;
}

// Run only for main's owner-direct checkpoints. Empty passes never start the SDK.
export function checkPendingSteering(workspace:string){
 const store=new AdmissionStore(workspace,RUNTIME_AUTHORITY);
 const keys=new Set(store.scanCheckpoints().records.filter(c=>
  c.scope.workspaceId==="main"&&c.scope.runtimeSessionKey==="agent:main:telegram:direct:"+c.actorId
  &&(c.stage==="persisted"||!!c.steerTargetRunId&&["run_attached","completion_observed"].includes(c.stage))
  &&!c.runId&&Date.parse(c.expiresAt)>Date.now()&&Date.now()-Date.parse(c.createdAt)>600000
 ).map(c=>c.scope.runtimeSessionKey));
 let admitted=0;
 for(const key of keys)admitted+=recoverSteering(workspace,key,true).length;
 return admitted;
}
