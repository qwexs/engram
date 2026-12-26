import {createStore} from '@tobilu/qmd'
import {mkdtempSync,mkdirSync,writeFileSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import assert from 'node:assert/strict'
const root=mkdtempSync(tmpdir()+'/bge-test-')
const live=process.argv.includes('--live')
let requests=0
const token=crypto.randomUUID()
process.env.PROBE_TOKEN=token
const server=live?Bun.serve({hostname:"127.0.0.1",port:39147,async fetch(req){
 if(req.headers.get("authorization")!=="Bearer "+token)return new Response(null,{status:403})
 const {input,model}=await req.json()
 if(model!=="baai/bge-m3"||input.length>4)return new Response(null,{status:400})
 requests++
 const r=await fetch("https://openrouter.ai/api/v1/embeddings",{method:"POST",redirect:"error",headers:{Authorization:"Bearer "+process.env.OPENROUTER_API_KEY,"Content-Type":"application/json"},body:JSON.stringify({input,model,encoding_format:"float"}),signal:AbortSignal.timeout(12000)})
 const b=await r.json()
 console.log("upstream",r.status,b.model)
 if(!r.ok||!["parasail-bge-m3",model].includes(b.model))return new Response(null,{status:502})
 return Response.json({model,data:b.data})
}}):Bun.serve({hostname:'127.0.0.1',port:0,async fetch(req){
 const {model,input}=await req.json();requests++
 return Response.json({model,data:input.map((v,i)=>({index:i,embedding:[1,...Array(1023).fill(0)]}))})
}})
const base='http://127.0.0.1:'+server.port+'/v1'
const collections={}
for(const name of ['alpha','beta','outside']){
 const path=root+'/'+name;mkdirSync(path);collections[name]={path,pattern:'*.md'}
 writeFileSync(path+'/shared.md','# Космос\nЛуна является спутником Земли.')
 writeFileSync(path+'/local.md','# Тест\n'+name+' учебная запись')
}
const opts={dbPath:root+'/test.sqlite',config:{collections,models:{embed:base+'#baai/bge-m3',embedOptions:live?{dimensions:1024,apiKeyEnv:'PROBE_TOKEN'}:{dimensions:1024}}}}
let s
try{
 s=await createStore(opts);await s.update()
 const names=['alpha','beta']
 async function run(){
 if(process.argv.includes('--batch')){const {embedBatch}=await import('../src/qmd/upstream-batch.ts');const report=await embedBatch(s,names);console.log(report);assert.equal(report.status,'processed');return}
 for(const collection of names){const r=await s.embed({collection});console.log(collection,r);assert.equal(r.errors,0)}
 }
 await run();const n=requests;await s.close();s=await createStore(opts);await run();assert.equal(requests,n);console.log("repeat calls",requests-n)
 for(const collection of names){
 const hits=await s.searchVector('спутник Земли',{collection});console.log(collection,hits.map(x=>x.filepath));if(live)assert(hits[0].filepath.endsWith('/shared.md'));assert(hits.length===2&&hits.every(x=>x.filepath.startsWith('qmd://'+collection+'/')))
 }
 console.log('passed',live?'live':'mock',requests)
}finally{await s?.close();server?.stop(true);rmSync(root,{recursive:true,force:true})}
