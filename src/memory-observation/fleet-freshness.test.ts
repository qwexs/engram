import {test,expect} from "bun:test";
import {fleetFreshness} from "./fleet-freshness";
test("independent fleet health: identity, complete membership, freshness, inner failures",()=>{
 const now=Date.now(),manifest={schedulerId:"f",workspaces:[{id:"a"},{id:"b"}]};
 const pass={schema:"engram.fleet-pass.v1",schedulerId:"f",at:new Date(now).toISOString(),status:"ok",
   results:["a","b"].map(workspaceId=>({workspaceId,exitCode:0,timedOut:false,semanticStatus:"ok"}))};
 expect(fleetFreshness(manifest,pass,now)).toEqual([]);
 expect(fleetFreshness(manifest,pass,now+1800001)).toContain("WD-FLEET-STALE");
 expect(fleetFreshness(manifest,null,now)).toContain("WD-FLEET-INVALID");
 expect(fleetFreshness(manifest,{...pass,results:[pass.results[0],pass.results[0]]},now)).toContain("WD-FLEET-INCOMPLETE");
 expect(fleetFreshness(manifest,{...pass,results:[pass.results[0],{...pass.results[1],timedOut:true}]},now)).toContain("WD-FLEET-UNHEALTHY");
});
