import {test,expect} from 'bun:test';
import {createHash} from 'node:crypto';
import {verifySteering} from './steering-admission.ts';
const p:any={actorId:'1',bindingFingerprint:'f',scope:{workspaceId:'main'},stage:'ledger_admitted',runId:'R',createdAt:new Date(100).toISOString(),sourceTurnId:'p'};
const cp:any={...p,sourceTurnId:'s',runId:null,stage:'persisted',sourceText:'yes',inboundMessageId:'2',replyToId:null};
const c={kind:'native_run_terminal',sourceTurnId:'p',runId:'R',entryId:'final'};
const u={source:'s',target:'R',actor:'1',owner:true,channel:'telegram',thread:null,messageId:'2',reply:null,hash:createHash('sha256').update('yes').digest('hex'),entryId:'e',seq:3,time:105};
const f={entryId:'final',seq:4,time:110,final:'R',ok:true};
test('steering requires a distinct source and one successful parent terminal',()=>{
 expect(verifySteering(cp,p,c,[u,f])).toBe(true);
 for(const rows of [[u],[u,u,f],[u,f,f],[u,{...f,ok:false}],[u,{...f,seq:2}],[u,{...f,entryId:'other'}]])
  expect(verifySteering(cp,p,c,rows)).toBeFalsy();
});
for(const patch of [{actor:'2'},{owner:false},{hash:'bad'},{messageId:'3'},{reply:'other'},{thread:4},{channel:'webchat'},{run:'R'},{target:'other'},{time:111}]){
 test('reject '+JSON.stringify(patch),()=>expect(verifySteering(cp,p,c,[{...u,...patch},f])).toBeFalsy());
}
test('reject other bindings, stale ownership and standalone sources',()=>{
 for(const patch of [{bindingFingerprint:'x'},{stage:'completion_observed'},{sourceTurnId:'other'},{scope:{}}])
 expect(verifySteering(cp,{...p,...patch},c,[u,f])).toBeFalsy();
 expect(verifySteering({...cp,runId:'R'},p,c,[u,f])).toBeFalsy();
});
test('non-owner topics require a matching actor and exact topic; no direct crossover',()=>{
 const m={...u,owner:false,thread:12};
 expect(verifySteering(cp,p,c,[m,f],false,'12')).toBe(true);
 expect(verifySteering(cp,p,c,[m,f],false,'13')).toBeFalsy();
 expect(verifySteering(cp,p,c,[m,f],false)).toBeFalsy();
 expect(verifySteering(cp,p,c,[m,f],true,'12')).toBeFalsy();
 expect(verifySteering(cp,p,c,[{...m,actor:'9'},f],false,'12')).toBeFalsy();
 expect(verifySteering(cp,{...p,actorId:'9'},c,[m,f],false,'12')).toBeFalsy();
 expect(verifySteering(cp,p,c,[{...m,thread:null},f],false,'12')).toBeFalsy();
});
