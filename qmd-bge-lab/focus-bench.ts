// Offline routing benchmark: real CLI + SDK, deterministic loopback model doubles.
// Run: FORK_CLI=/absolute/path/to/src/cli/qmd.ts bun focus-bench.ts
import {createStore} from '@tobilu/qmd'
import {executeQmdRead} from '../src/qmd/read.ts'
import {hybridSearch} from '../src/qmd/upstream-search.ts'
import {mkdtempSync,mkdirSync,writeFileSync,rmSync,readFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import assert from 'node:assert/strict'
const cli=process.env.FORK_CLI
assert(cli && cli.startsWith('/'))
const debug=process.argv.includes("--debug")
const root=mkdtempSync(tmpdir()+'/focus-bench-')
const pairs=[['луна','ночное светило'],['пароход','морское судно'],['врач','медицинский специалист'],['мороз','сильный холод'],['самолёт','воздушный лайнер']]
const id=(s:string)=>pairs.findIndex(p=>p.some(x=>s.toLowerCase().includes(x)))
let calls=0
const rerank=async(q:string,docs:string[])=>{
  calls++
  return Response.json({results:docs.map((d,index)=>({index,relevance_score:id(d)===id(q)?.99:.01})).sort((a,b)=>b.relevance_score-a.relevance_score)})
}
const server=Bun.serve({hostname:'127.0.0.1',port:0,async fetch(req){
 const {input,model,query,documents}=await req.json()
 if(documents)return rerank(query,documents)
 calls++
 return Response.json({model,data:input.map((v:string,index:number)=>({index,embedding:Array.from({length:1024},(_,j)=>+(j===id(v)+1))}))})
}})
const url='http://127.0.0.1:'+server.port+'/v1'
const names=Array.from({length:debug?10:200},(_,i)=>'scope'+i)
const collections=Object.fromEntries(names.map((name,i)=>{
 const path=root+'/'+name;mkdirSync(path)
 writeFileSync(path+'/note.md','# '+(pairs[i-2]?.[0]??'Архив')+'\nЗапись номер '+i)
 return [name,{path,pattern:'**/*.md'}]
}))
const db=root+'/bench.sqlite'
writeFileSync(root+'/bench.yml',JSON.stringify({collections}))
writeFileSync(root+'/stub.js',`const real=fetch;globalThis.fetch=(u,o)=>{if(String(u).startsWith("https://api.jina.ai/"))return real("${url}/rerank",o);if(!String(u).startsWith("${url}/"))throw Error("offline");return real(u,o)}`)
const env={PATH:process.env.PATH,PWD:root,INDEX_PATH:db,QMD_CONFIG_DIR:root,QMD_LLM_PROVIDER:'gonka',GONKA_API_KEY:'fake',GONKA_EMBED_MODEL:'BAAI/bge-m3',GONKA_BASE_URL:url,GONKA_PROXY_URL:'',QMD_RERANK_PROVIDER:'jina',JINA_API_KEY:'fake',JINA_PROXY_URL:'',XDG_CACHE_HOME:root}
const prefixArgs=['-a','-o',root+'/stats','-f','%U %S %M',process.execPath,'--preload',root+'/stub.js',cli]
let store
try{
 for(const args of [['update'],['embed','--format','json',...names.flatMap(n=>['-c',n])]]){
 const p=Bun.spawn(['/usr/bin/time',...prefixArgs,'--index','bench',...args],{env,cwd:root,stdout:'ignore',stderr:'pipe'})
 const err=await new Response(p.stderr).text()
 if(await p.exited)throw Error(err.slice(-500))
 }
 store=await createStore({dbPath:root+'/new.sqlite',config:{collections,models:{embed:url+'#baai/bge-m3',embedOptions:{dimensions:1024}}}})
 await store.update();assert.equal((await store.embed()).errors,0)
 for(const size of (debug?[10]:[10,30,50,100,200])){
 const scope=names.slice(0,size)
 const context={workspace:root,workspaceSource:'explicit',topology:'shared',selector:{kind:'named',name:'bench'},physicalIndex:{path:db,key:'bench',exists:true},warnings:[],policy:{ownedCollections:scope,readableCollections:scope},command:{executable:'/usr/bin/time',prefixArgs}} as const
 for(let k=0;k<(debug?2:10);k++){
 const query=pairs[k>>1][k%2]
 for(const mode of k%2?['B','C','A']:['A','C','B']){
 calls=0;writeFileSync(root+'/stats','')
 const cpu=process.cpuUsage(),start=performance.now()
 let files:string[]
 if(mode==='C'){
 files=(await hybridSearch(store,query,scope,scope,'fake',async(_,init)=>{const b=JSON.parse(String(init.body));return rerank(query,b.documents)})).map(x=>x.filepath)
 }else{
 const result=await executeQmdRead({...context,warnings:[],command:{executable:'/usr/bin/time',prefixArgs}},{operation:'query',collections:scope,query,limit:10,focus:mode==='B'?scope[0]:undefined},{env})
 files=result.data.results.map((r:any)=>r.file.replace('?index=bench',''))
 if(debug)console.error(files,result.data.focus)
 }
 const ms=Math.round(performance.now()-start),used=process.cpuUsage(cpu)
 const stats=readFileSync(root+'/stats','utf8').trim().split('\n').map(l=>l.split(' ').map(Number))
 const cpuMs=mode==='C'?(used.user+used.system)/1000:stats.reduce((v,r)=>v+1000*(r[0]+r[1]),0)
 const rss=mode==='C'?process.memoryUsage().rss/1024:Math.max(...stats.map(r=>r[2]))
 assert(files.every(f=>scope.some(n=>f.startsWith('qmd://'+n+'/'))))
 console.log(JSON.stringify({size,mode,k,ms,cpuMs,rss,calls,hit:files.slice(0,10).includes('qmd://scope'+((k>>1)+2)+'/note.md')}))
 }
 }
 }
}finally{await store?.close();server.stop(true);rmSync(root,{recursive:true,force:true})}
