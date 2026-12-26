import {test,expect} from "bun:test";
import {executeQmdRead} from "./read.ts";
import {parseQmdReadArgs} from "../cli/qmd-read-args.ts";
import {mkdtempSync,rmSync,readFileSync,existsSync} from "node:fs";
import {tmpdir} from "node:os";
import {join,resolve} from "node:path";
import type {QmdContext} from "./types.ts";
const names=["own",...Array.from({length:158},(_,i)=>"team"+(i+1))];
test("full scope: reject retired option, authorize first, retain all 159 collections",async()=>{
 const workspace=mkdtempSync(join(tmpdir(),"focus-"));
 try{
 const log=join(workspace,"calls");
 const c:QmdContext={workspace,workspaceSource:"explicit",topology:"shared",selector:{kind:"named",name:"test"},
 physicalIndex:{key:"test",exists:false,path:join(workspace,"test.sqlite")},warnings:[],
 policy:{ownedCollections:["own"],readableCollections:names},
 command:{executable:process.execPath,prefixArgs:[resolve(import.meta.dir,"../../tests/fixtures/fake-qmd.js")]}};
 const opts={env:{FAKE_QMD_LOG:log,FAKE_QMD_RESULTS_BY_QUERY:JSON.stringify({term:[{file:"qmd://team158/m.md"}],empty:[],bad:[{file:"qmd://alien/m.md"}]})}};
 const args=["term",...names.flatMap(n=>["-c",n])];
 expect(()=>parseQmdReadArgs([...args,"--focus","own"])).toThrow("Unknown QMD read option");
 const req={operation:"query" as const,...parseQmdReadArgs(args)};
 await expect(executeQmdRead(c,{...req,collections:[...names,"alien"]},opts)).rejects.toThrow();
 expect(existsSync(log)).toBeFalse();
 const a=await executeQmdRead(c,req,opts);
 const calls=readFileSync(log,"utf8").trim().split("\n").map(x=>JSON.parse(x));
 expect(calls).toHaveLength(1);
 expect(calls[0].flatMap((x:string,i:number)=>x==="-c"?[calls[0][i+1]]:[]).sort()).toEqual([...names].sort());
 expect(a.data.results).toEqual([{file:"qmd://team158/m.md"}]);
 }finally{rmSync(workspace,{recursive:true,force:true})}
});
