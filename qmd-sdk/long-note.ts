import {createStore} from '@tobilu/qmd'
import {startBgeTransport} from '../src/qmd/bge-transport.ts'
import {verifyBatch} from '../src/qmd/upstream-completion.ts'
import {mkdtempSync,writeFileSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import assert from 'node:assert/strict'
const root=mkdtempSync(tmpdir()+'/long-note-')
const text=Array.from({length:5000},(_,i)=>'Учебный раздел '+i+' о развитии транспорта в городе.\n').join('')
writeFileSync(root+'/long.md',text)
const sizes:number[]=[]
const transport=await startBgeTransport('fixture',39149,{
  async post(_,init){
    const {input,model}=JSON.parse(String(init.body))
    sizes.push(input.length)
    return Response.json({model,data:input.map((_:string,index:number)=>({index,embedding:[1,...Array(1023).fill(0)]}))})
  },async wait(ms,signal){if(process.argv.includes("--paced"))await Bun.sleep(ms);signal.throwIfAborted()}
})
process.env.BENCH_LOCAL=transport.token
let store
try{
  store=await createStore({dbPath:root+'/test.sqlite',config:{collections:{notes:{path:root,pattern:'*.md'}},models:{embed:transport.baseUrl+'#baai/bge-m3',embedOptions:{dimensions:1024,apiKeyEnv:'BENCH_LOCAL'}}}})
  await store.update()
  const check=await verifyBatch(store,['notes'],['notes'])
  console.log({characters:text.length,requests:sizes.length,largest:Math.max(...sizes),chunks:check.first?.results[0]?.chunksEmbedded,verified:check.status})
  assert.equal(check.status,'verified')
  assert(Math.max(...sizes)<=4 && sizes.length>8)
}finally{
  transport.close()
  delete process.env.BENCH_LOCAL
  await store?.close()
  rmSync(root,{recursive:true,force:true})
}
