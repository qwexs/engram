import { expect,test } from "bun:test";
import { mkdtempSync,writeFileSync,rmSync,existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { routesOnly } from "./worker-route-snapshot.mjs";
import { workerHostRoutes } from "./worker-host-routes.ts";

test("route fields preserve exclusions, duplicates and inactive topics, not unrelated data",()=>{
  const route={agentId:"a",type:"route",session:{dmScope:"per-account-channel-peer"},
    match:{channel:"telegram",accountId:"*",peer:{kind:"direct",id:12},roles:["private"]}};
  const config={agents:{entries:[{id:"a",workspace:"/a",model:"private"}]},bindings:[route,route],
    channels:{telegram:{groups:{g:{enabled:true,topics:{t:{enabled:false,agentId:"a",systemPrompt:"private"}}}}}}};
  const h=routesOnly(config,true);
  expect(h.bindings).toHaveLength(2);
  expect(h.bindings[0]).toEqual({...route,match:{...route.match,roles:true}});
  expect(h.channels?.telegram.groups.g.topics.t.enabled).toBe(false);
  expect(JSON.stringify(h)).not.toContain("private");
  expect(routesOnly(config,false).channels).toBeUndefined();
  expect(()=>routesOnly({...config,channels:null},true)).toThrow();
});

test("one fresh SDK read per call; never fallback on SDK failure",()=>{
  const dir=mkdtempSync(join(tmpdir(),"route-read-")),prev=process.env.PATH;
  try {
    process.env.PATH=dir+":"+prev;
    writeFileSync(join(dir,"openclaw"),'#!/bin/sh\ntouch "' + dir + '/cli"\nexit 1\n',{mode:0o755});
    writeFileSync(join(dir,"package.json"),JSON.stringify({name:"openclaw",exports:{"./plugin-sdk/runtime-config-snapshot":"./sdk.mjs"}}));
    const sdk=join(dir,"sdk.mjs");
    for(const id of ["a","b"]){
      writeFileSync(sdk,'let n=0;export const captureRuntimeConfigAsyncReader=()=>async()=>{n++};export function readRuntimeConfig(){if(n!==1)throw Error();return {agents:{entries:{'+id+':{workspace:"/x"}}},bindings:[]}}');
      expect(Object.keys(workerHostRoutes("peer").agents.entries)).toEqual([id]);
    }
    writeFileSync(sdk,'throw Error("private")');
    expect(()=>workerHostRoutes("peer")).toThrow("host route read-back failed");
    expect(existsSync(join(dir,"cli"))).toBe(false);
    rmSync(join(dir,"package.json"));
    expect(()=>workerHostRoutes("peer")).toThrow();
    expect(existsSync(join(dir,"cli"))).toBe(true);
  } finally {process.env.PATH=prev;rmSync(dir,{recursive:true,force:true});}
});
