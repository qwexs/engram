import {createStore} from '@tobilu/qmd'
import {mkdtempSync,mkdirSync,writeFileSync,rmSync,readFileSync,renameSync} from 'node:fs'
import {tmpdir} from 'node:os'
import assert from 'node:assert/strict'
const cli=process.env.FORK_CLI
assert(cli&&cli.startsWith('/'))
const root=mkdtempSync(tmpdir()+'/qmd-recovery-')
const path=root+'/notes'
mkdirSync(path)
const collections={notes:{path,pattern:'*.md'}}
writeFileSync(root+'/old.yml',JSON.stringify({collections}))
const write=(s:string)=>writeFileSync(path+'/one.md','# '+s+'\n')
function switchTo(mode:string){
 writeFileSync(root+'/next',mode)
 renameSync(root+'/next',root+'/active')
}
async function old(...args:string[]){
 const p=Bun.spawn([process.execPath,cli!,'--index','old',...args],{cwd:root,env:{
 PATH:process.env.PATH,PWD:root,INDEX_PATH:root+'/old.sqlite',QMD_CONFIG_DIR:root,
 XDG_CACHE_HOME:root,QMD_LLM_PROVIDER:'gonka',GONKA_BASE_URL:url,GONKA_API_KEY:'fake',GONKA_EMBED_MODEL:'BAAI/bge-m3',GONKA_PROXY_URL:''
 },stdout:'pipe',stderr:'ignore'})
 const out=await new Response(p.stdout).text()
 assert.equal(await p.exited,0)
 return out
}
const server=Bun.serve({hostname:'127.0.0.1',port:0,async fetch(req){
 const {input,model}=await req.json()
 return Response.json({model,data:input.map((v:string,index:number)=>{
  const embedding=Array(1024).fill(0)
  embedding[0]=v.includes('мандарин')?0:v.includes('лимон')?0.6:1
  embedding[1]=v.includes('мандарин')?1:v.includes('лимон')?0.8:0
  return {index,embedding}
 })})
}})
const url='http://127.0.0.1:'+server.port+'/v1'
const green=await createStore({dbPath:root+'/new.sqlite',config:{collections,models:{embed:url+'#baai/bge-m3',embedOptions:{dimensions:1024}}}})
async function count(term:string){
 return readFileSync(root+'/active','utf8')==='old'
 ? JSON.parse(await old('search',term,'-c','notes','--json')).length
 : (await green.searchLex(term,{collection:'notes'})).length
}
async function vectors(legacy:boolean,changed:boolean){
 if(legacy)await old('embed','--format','json','-c','notes')
 else assert.equal((await green.embed()).errors,0)
 for(const term of ['апельсин','мандарин']){
  const first=legacy?JSON.parse(await old('vsearch',term,'-c','notes','--json'))[0]?.file
   :(await green.searchVector(term,{collection:'notes',limit:2}))[0]?.filepath
  const expected=(term==='мандарин')===changed?'one.md':'control.md'
  console.log(legacy,term,first)
  assert.equal(first?.split('?')[0],'qmd://notes/'+expected)
 }
}
try{
 writeFileSync(path+'/control.md','# лимон\n')
 write('апельсин')
 await old('update')
 await vectors(true,false)
 switchTo('old')
 assert.equal(await count('апельсин'),1)
 await green.update()
 await vectors(false,false)
 switchTo('green')
 assert.equal(await count('апельсин'),1)
 write('мандарин')
 await green.update()
 assert.equal(await count('мандарин'),1)
 await vectors(false,true)
 await old('update')
 await vectors(true,true)
 assert.equal(JSON.parse(await old('search','мандарин','-c','notes','--json')).length,1)
 switchTo('old')
 assert.equal(await count('мандарин'),1)
 assert.equal(await count('апельсин'),0)
 console.log('lexical and vector rollback with delta passed')
}finally{
 server.stop(true)
 await green.close()
 rmSync(root,{recursive:true,force:true})
}
