import {test,expect} from "bun:test";
import {executeQmdRead} from "./read.ts";
import {parseQmdReadArgs} from "../cli/qmd-read-args.ts";
import {mkdtempSync,rmSync,readFileSync,existsSync} from "node:fs";
import {tmpdir} from "node:os";
import {join,resolve} from "node:path";
import type {QmdContext} from "./types.ts";
const names=["own",...Array.from({length:158},(_,i)=>"team"+(i+1))];
test("explicit focus: authorize first, lexical sweep then bounded hybrid, preserve top hits",async()=>{
 const workspace=mkdtempSync(join(tmpdir(),"focus-"));
 try{
 const log=join(workspace,"calls");
 const c:QmdContext={workspace,workspaceSource:"explicit",topology:"shared",selector:{kind:"named",name:"test"},
 physicalIndex:{key:"test",exists:false,path:join(workspace,"test.sqlite")},warnings:[],
 policy:{ownedCollections:["own"],readableCollections:names},
 command:{executable:process.execPath,prefixArgs:[resolve(import.meta.dir,"../../tests/fixtures/fake-qmd.js")]}};
 const opts={env:{FAKE_QMD_LOG:log,FAKE_QMD_RESULTS_BY_QUERY:JSON.stringify({term:[{file:"qmd://team158/m.md"}],empty:[],bad:[{file:"qmd://alien/m.md"}]})}};
 const req={operation:"query" as const,...parseQmdReadArgs(["term","--focus","own",...names.flatMap(n=>["-c",n])])};
 await expect(executeQmdRead(c,{...req,focus:"alien"},opts)).rejects.toThrow();
 await expect(executeQmdRead(c,{...req,collections:[...names,"alien"]},opts)).rejects.toThrow();
 expect(existsSync(log)).toBeFalse();
 const a=await executeQmdRead(c,req,opts);
 const calls=readFileSync(log,"utf8").trim().split("\n").map(x=>JSON.parse(x));
 expect(calls.map(x=>x.filter((s:string)=>s==="-c").length)).toEqual([159,2]);
 expect(a.data.focus?.hybridCollections).toEqual(["own","team158"]);
 const full=await executeQmdRead(c,{...req,focus:undefined},opts);
 expect(full.data.results).toEqual(a.data.results);
 expect((await executeQmdRead(c,{...req,query:"empty"},opts)).data.focus?.hybridCollections).toEqual(["own"]);
 await expect(executeQmdRead(c,{...req,query:"bad"},opts)).rejects.toThrow();
 }finally{rmSync(workspace,{recursive:true,force:true})}
});
