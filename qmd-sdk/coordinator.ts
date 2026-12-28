import {createStore} from '@tobilu/qmd'
import {mkdtempSync,mkdirSync,writeFileSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import assert from 'node:assert/strict'
import {startBgeTransport} from '../src/qmd/bge-transport.ts'
import {executeQmdRead} from '../src/qmd/read.ts'
import {bindUpstream} from '../src/qmd/upstream-binding.ts'

import {runQmdMaintenance,markQmdDirty,readQmdMaintenanceState} from '../src/qmd/maintenance.ts'
import type {QmdContext,QmdCallerContext} from '../src/qmd/types.ts'

const live = process.argv.includes('--live')
const names = ['alpha','beta']
const root = mkdtempSync(tmpdir()+'/engram-sdk-')
const dbPath = root+'/test.sqlite'
const stateRoot = root+'/state'
const indexKey = 'synthetic-sdk'
const context: QmdContext = {
  workspace:root, workspaceSource:'explicit',topology:'shared',
  selector:{kind:'named',name:'synthetic'},physicalIndex:{path:dbPath,key:indexKey,exists:true},
  command:{executable:'sdk-only',prefixArgs:[]},
  policy:{ownedCollections:names,readableCollections:names},warnings:[]
}
const caller:QmdCallerContext={kind:'coordinator',capabilities:['maintenance'],allowedCollections:names}
const fixture = {post:async (_url:string,init:RequestInit)=>{
  const {input,model}=JSON.parse(String(init.body))
  return Response.json({model,data:input.map((_:string,index:number)=>({index,embedding:[1,...Array(1023).fill(0)]}))})
},wait:async()=>{}}
const transport = await startBgeTransport(live?process.env.OPENROUTER_API_KEY!:'fixture',39148,live?undefined:fixture)
process.env.SYNTHETIC_BGE_TOKEN=transport.token
const collections:Record<string,{path:string;pattern:string}>={}
let store:Awaited<ReturnType<typeof createStore>>|undefined
try {
  for(const name of [...names,'outside']){
    const path=root+'/'+name
    mkdirSync(path)
    collections[name]={path,pattern:'*.md'}
    writeFileSync(path+'/moon.md','# Луна\nЛуна является естественным спутником Земли.')
    writeFileSync(path+'/other.md','# Климат\n'+name+' температура воздуха')
  }
  const sdk=store=await createStore({dbPath,config:{collections,models:{
    embed:transport.baseUrl+'#baai/bge-m3',embedOptions:{dimensions:1024,apiKeyEnv:'SYNTHETIC_BGE_TOKEN'}
  }}})
  writeFileSync(dbPath+'.engram-sdk.json',JSON.stringify({schema:'engram.qmd.sdk.v1',name:'synthetic',
    paused:false,path:dbPath}),{mode:0o600,flag:'wx'})
  const mark=()=>markQmdDirty(stateRoot,{indexKey,collections:names,reason:'synthetic'})
  let fail=true, race=false
  const binding=bindUpstream(context.physicalIndex,{
    dbPath:sdk.dbPath,searchLex:sdk.searchLex.bind(sdk),searchVector:sdk.searchVector.bind(sdk),
    listCollections:()=>sdk.listCollections(),update:opts=>sdk.update(opts),
    async embed(opts){
      if(fail&&opts.collection==='beta')throw Error('injected')
      if(race){race=false;await mark()}
      return sdk.embed(opts)
    }
  },live?process.env.JINA_API_KEY!:'mock',
    live?undefined:async(_,init)=>Response.json({results:JSON.parse(String(init.body)).documents.map((_:string,index:number)=>({index,relevance_score:0.5}))}))
  const {execute}=binding
  const run=()=>runQmdMaintenance({context,caller,collections:names,stateRoot,execute,timeoutMs:90000})
  const dirty=()=>readQmdMaintenanceState(stateRoot,indexKey).dirty.vectors
  await mark()
  const first=run()
  assert.equal((await run()).status,'deferred')
  const partial=await first
  console.log('failure',partial.error?.phase,partial.update?.structuredData)
  assert.equal(partial.error?.phase,'embed')
  assert(dirty())
  fail=false
  assert.equal((await run()).status,'ok')
  assert(!dirty())
  const n=transport.metrics.requests
  race=true
  await mark()
  assert.equal((await run()).status,'ok')
  assert(dirty())
  assert.equal((await run()).status,'ok')
  assert(!dirty())
  assert.equal(transport.metrics.requests,n)
  console.log('concurrency, recovery, dirty generation, no-op passed',n)
  const reader={sdk:binding.sdk}
  const query={operation:'query' as const,query:'спутник Земли',collections:['alpha']}
  await assert.rejects(executeQmdRead(context,{...query,collections:['outside']},reader))
  await assert.rejects(executeQmdRead(context,query,{...reader,caller}))
  await assert.rejects(executeQmdRead(context,{...query,collections:[]},reader))
  for(const bad of [{key:'wrong'},{path:root+'/wrong.sqlite'}]){
    await assert.rejects(executeQmdRead({...context,physicalIndex:{...context.physicalIndex,...bad}},query,reader))
  }
  assert.equal(transport.metrics.requests,n)
  for(const collection of names){
    for(const operation of ['search','vsearch','query'] as const){
      const result=await executeQmdRead(context,{operation,query:operation==='search'?'Луна':query.query,collections:[collection],limit:1},reader)
      const hits=JSON.parse(result.stdout)
      assert.deepEqual(result.data.results,hits)
      assert.equal(hits.length,1)
      assert(hits[0].file.startsWith('qmd://'+collection+'/')&&hits[0].line>=1&&Number.isFinite(hits[0].score))
      assert.equal(result.data.operationRecord.indexKey,indexKey)
      if(live&&operation==='query')assert(hits[0].file.endsWith('/moon.md'))
      console.log(collection,operation,hits[0].file)
    }
  }
  console.log('passed',live?'live':'mock')
}finally{
  transport.close()
  delete process.env.SYNTHETIC_BGE_TOKEN
  await store?.close()
  rmSync(root,{recursive:true,force:true})
}
