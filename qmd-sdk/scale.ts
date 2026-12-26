import {createStore} from '@tobilu/qmd'
import {startBgeTransport} from '../src/qmd/bge-transport.ts'
import {hybridSearch} from '../src/qmd/upstream-search.ts'
import {mkdtempSync,mkdirSync,writeFileSync,rmSync,statSync} from 'node:fs'
import {tmpdir} from 'node:os'
import assert from 'node:assert/strict'
const live=process.argv.includes('--live')
const cases=[
 ['Луна обращается вокруг Земли','естественный спутник нашей планеты'],
 ['Пароход перевозит грузы по реке','речное судно с двигателем на пару'],
 ['Мороз сковал озеро льдом','замерзание водоёма при низкой температуре'],
 ['Самолёт приземлился в аэропорту','посадка воздушного лайнера'],
 ['Пекарь выпекает хлеб в печи','кто готовит горячие булки'],
 ['Библиотекарь выдаёт книги читателям','где взять роман на дом'],
 ['Годовая подписка продлевается автоматически','регулярная оплата сервиса каждые двенадцать месяцев'],
 ['Смена пароля восстанавливает доступ к аккаунту','забыл секретную комбинацию для входа'],
 ['Архив базы создаётся каждую ночь','резервная копия данных после полуночи'],
 ['Отправка заказа курьером на следующий день','доставка покупки завтра']
]
const root=mkdtempSync(tmpdir()+'/scale-qmd-')
const names=Array.from({length:223},(_,i)=>'set'+i)
const targets=cases.map((_,i)=>names[12+23*i])
const mock={post:async(_:string,init:RequestInit)=>{
 const {input,model}=JSON.parse(String(init.body))
 return Response.json({model,data:input.map((_:string,index:number)=>({index,embedding:[1,...Array(1023).fill(0)]}))})
},wait:async()=>{}}
const transport=await startBgeTransport(live?process.env.OPENROUTER_API_KEY!:'test',39151,live?undefined:mock)
process.env.SCALE_LOCAL_TOKEN=transport.token
let store:Awaited<ReturnType<typeof createStore>>|undefined
try{
 const collections=Object.fromEntries(names.map((name,i)=>{
  const path=root+'/'+name
  mkdirSync(path)
  const target=targets.indexOf(name)
  for(let j=0;j<57+Number(i<74);j++){
   const text=j===0&&target>=0?cases[target][0]:'Инвентарная карточка склада, ряд '+j
   writeFileSync(path+'/'+j+'.md','# '+text+'\n')
  }
  return [name,{path,pattern:'*.md'}]
 }))
 const opts={dbPath:root+'/new.sqlite',config:{collections,models:{embed:transport.baseUrl+'#baai/bge-m3',embedOptions:{dimensions:1024,apiKeyEnv:'SCALE_LOCAL_TOKEN'}}}}
 store=await createStore(opts)
 const update=await store.update()
 console.log('indexed',update.indexed,update.collections)
 assert.equal(update.indexed,12785)
 const batch={maxDocsPerBatch:4,maxBatchBytes:12000}
 for(let i=0;i<3;i++){
  const result:{errors:number;docsProcessed:number;chunksCopied:number;nothingToDo:boolean}=await store.embed(batch)
  console.log('pass',i,result.docsProcessed,result.chunksCopied,result.errors,transport.metrics.requests)
  assert.equal(result.errors,0)
  if(i===2)assert(result.nothingToDo&&!result.chunksCopied)
 }
 if(process.argv.includes("--analyze"))store.internal.db.exec("ANALYZE")
 await store.close()
 const before=transport.metrics.requests
 store=await createStore(opts)
 assert((await store.embed(batch)).nothingToDo)
 assert.equal(transport.metrics.requests,before)
 console.log('reopened',statSync(opts.dbPath).size)
 if(process.argv.includes('--profile')){
  assert(!live)
  const db=store.internal.db
  const prepare=db.prepare.bind(db)
  const stats:Record<string,number[]>={}
  Object.assign(db,{prepare:(sql:string)=>{
   const stmt=prepare(sql)
   const kind=sql.includes('embedding MATCH')?'knn':sql.includes('json_each')?'resolve':''
   if(kind){
    const all=stmt.all.bind(stmt)
    Object.assign(stmt,{all:(...args:any[])=>{
     const t=performance.now(),r=all(...args)
     const a=stats[kind]??=[0,0]
     a[0]++;a[1]+=performance.now()-t
     return r
    }})
   }
   return stmt
  }})
  let expected
  for(const sql of ['SELECT 1','ANALYZE','PRAGMA cache_size=-131072','PRAGMA mmap_size=1073741824']){
   db.exec(sql)
   for(let i=0;i<2;i++){
    for(const k in stats)delete stats[k]
    const t=performance.now()
    const rows=await store.searchVector('test',{collection:names,limit:10})
    const files=rows.map(r=>r.filepath)
    expected??=files
    assert.deepEqual(files,expected)
    console.log(sql,i,performance.now()-t,JSON.stringify(stats))
   }
  }
 }
 const key=live?process.env.JINA_API_KEY!:'fixture'
 const rerank=live?undefined:async(_:string,init:RequestInit)=>Response.json({results:JSON.parse(String(init.body)).documents.map((_:string,index:number)=>({index,relevance_score:.5}))})
 const reopened=store; const times:number[]=[]
 let hits=0,top=0
 for(let k=0;k<(live?20:2);k++){
  const i=k%10,start=performance.now()
  let lex=0,vec=0; const measured={searchLex:async (...args:Parameters<typeof reopened.searchLex>)=>{const r=await reopened.searchLex(...args);lex=performance.now()-start;return r},searchVector:async (...args:Parameters<typeof reopened.searchVector>)=>{const r=await reopened.searchVector(...args);vec=performance.now()-start-lex;return r}}; const rows=await hybridSearch(measured,cases[i][k<10?0:1],names,names,key,rerank)
  const ms=Math.round(performance.now()-start)
  times.push(ms)
  const rank=rows.findIndex(r=>r.filepath==='qmd://'+targets[i]+'/0.md')+1
  hits+=Number(rank>0&&rank<=10);top+=Number(rank===1)
  console.log("query",k,rank,ms,Math.round(lex),Math.round(vec),Math.round(ms-lex-vec))
 }
 const limited=await hybridSearch(store,cases[0][0],names.slice(0,10),names.slice(0,10),key,rerank)
 assert(limited.length&&limited.every(r=>names.slice(0,10).includes(r.collectionName)))
 times.sort((a,b)=>a-b)
 console.log('summary',JSON.stringify({live,hits,top,n:times.length,median:(times[times.length/2-1]+times[times.length/2])/2,p95:times[Math.ceil(times.length*.95)-1],scope:true}))
}finally{
 transport.close()
 delete process.env.SCALE_LOCAL_TOKEN
 await store?.close()
 rmSync(root,{recursive:true,force:true})
}
