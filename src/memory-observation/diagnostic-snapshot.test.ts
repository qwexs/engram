import {expect, test} from "bun:test";
import {mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {diagnosticSnapshot} from "./diagnostic-snapshot.ts";

for (const mode of ["stable","edit","replace","remove","arrival","corrupt"]) {
  test("diagnostic snapshot: " + mode, () => {
    const dir = mkdtempSync(join(tmpdir(),"worker-reads-"));
    const file = join(dir,"one");
    try {
      writeFileSync(file,"1");
      let loads = 0, passes = 0;
      function load(path:string, watch?:(file:string,bytes:number)=>void) {
        loads++;
        return readdirSync(path).sort().map(name => {
          const p = join(path,name);
          watch?.(p,1);
          return JSON.parse(readFileSync(p,"utf8"));
        });
      }
      const run = () => diagnosticSnapshot(load, get => {
        passes++;
        get(dir);
        if (passes === 1) {
          if (mode === "edit") writeFileSync(file,"2");
          if (mode === "replace") { writeFileSync(file+".tmp","2"); renameSync(file+".tmp",file); }
          if (mode === "arrival") writeFileSync(join(dir,"two"),"2");
          if (mode === "remove") rmSync(file);
          if (mode === "corrupt") writeFileSync(file,"?");
        }
        return get(dir);
      });
      if (mode === "corrupt") expect(run).toThrow();
      else expect(run()).toEqual(mode==="stable" ? [1] : mode==="arrival" ? [1,2] : mode==="remove" ? [] : [2]);
      expect(passes).toBe(mode==="stable" ? 1 : 2);
      if (mode==="stable") {
        expect(loads).toBe(2); // initial snapshot plus content verification
        writeFileSync(file,"3");
        expect(run()).toEqual([3]);
      }
    } finally { rmSync(dir,{recursive:true,force:true}); }
  });
}

for (const churn of [false,true]) test("bounded replay of heavily reused rows; continuous changes="+churn,()=>{
  let generation=0, loads=0, passes=0;
  const result=diagnosticSnapshot(()=>{loads++;return generation;},get=>{
    passes++;
    let last=0;
    for(let i=0;i<24;i++)last=get("queue");
    if(passes===1||(churn&&passes===2))generation++;
    return last;
  });
  expect(result).toBe(generation);
  expect(passes).toBe(churn?3:2);
  expect(loads).toBe(churn?28:4);
});

test("a failed content verification goes directly to fresh reads",()=>{
  let loads=0;
  const result=diagnosticSnapshot(()=>{if(++loads===2)throw Error("unreadable");return loads;},get=>{
    let last=0;
    for(let i=0;i<8;i++)last=get("queue");
    return last;
  });
  expect(result).toBe(10);
});
