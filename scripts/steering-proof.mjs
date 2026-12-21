// Trusted SDK read only. Never return message bodies or accept caller-supplied history.
import {createRequire} from 'node:module';
import {readFileSync,realpathSync} from 'node:fs';
import {createHash} from 'node:crypto';
const sdk=createRequire(realpathSync(process.argv[2]));
const {captureRuntimeConfigAsyncReader}=await import(sdk.resolve('openclaw/plugin-sdk/runtime-config-snapshot'));
await captureRuntimeConfigAsyncReader()();
const {readSessionTranscriptVisibleMessageDelta:delta}=await import(sdk.resolve('openclaw/plugin-sdk/session-transcript-runtime'));
const {sessionKey,sessionId,ids,runs,start}=JSON.parse(readFileSync(0,'utf8'));
const agentId=/^agent:([a-z0-9_-]+):telegram:(?:direct:\d+|group:-\d+:topic:\d+)$/.exec(sessionKey)?.[1];
if(!agentId||!sessionId||ids.length>64) throw Error('scope');
const entries=[];
let cursor=start??undefined,bytes=0; const cursors=[];
for(let page=0;page<512;page++){
 const p=await delta({agentId,sessionKey,sessionId,cursor,maxMessages:256,maxBytes:8388608});
 if(p.kind!=='page'||p.requiredBytes||!p.cursor||(p.hasMore&&p.cursor===cursor)||
    (bytes+=Buffer.byteLength(JSON.stringify(p)))>768*1024*1024)throw Error('incomplete');
 for(const {message:m,entryId,seq} of p.entries){
  const a=m.__openclaw??{};
  if(m.role==='user'&&ids.includes(m.idempotencyKey)){
   const text=typeof m.content==='string'?m.content:Array.isArray(m.content)&&m.content.every(v=>v.type==='text')?m.content.map(v=>v.text).join('\n'):'';
   entries.push({entryId,seq,source:m.idempotencyKey,actor:a.senderId,owner:a.senderIsOwner,channel:a.transport?.channel,
    messageId:a.transport?.messageId,reply:a.transport?.replyToId??null,thread:a.transport?.threadId??null,
    target:a.steerTargetRunId,run:a.runId,time:m.timestamp,hash:createHash('sha256').update(text).digest('hex')});
  }
  if(m.role==='assistant'&&a.runTerminal&&runs.includes(a.runId))
   entries.push({entryId,seq,final:a.runId,ok:a.runTerminal===true&&a.mirrorOrigin==='codex-app-server'&&m.stopReason==='stop'&&m.provider==='openai',time:m.timestamp});
 }
 cursors.push(cursor);cursor=p.cursor;
 if(!p.hasMore){console.log(JSON.stringify({entries,start:cursors.at(-2),bytes}));process.exitCode=0;break;}
}
