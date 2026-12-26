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
 XDG_CACHE_HOME:root,QMD_LLM_PROVIDER:'gonka',GONKA_BASE_URL:'http://127.0.0.1:1/v1'
 },stdout:'pipe',stderr:'ignore'})
 const out=await new Response(p.stdout).text()
 assert.equal(await p.exited,0)
 return out
}
const green=await createStore({dbPath:root+'/new.sqlite',config:{collections}})
async function count(term:string){
 return readFileSync(root+'/active','utf8')==='old'
 ? JSON.parse(await old('search',term,'-c','notes','--json')).length
 : (await green.searchLex(term,{collection:'notes'})).length
}
try{
 write('апельсин')
 await old('update')
 switchTo('old')
 assert.equal(await count('апельсин'),1)
 await green.update()
 switchTo('green')
 assert.equal(await count('апельсин'),1)
 write('мандарин')
 await green.update()
 assert.equal(await count('мандарин'),1)
 await old('update')
 assert.equal(JSON.parse(await old('search','мандарин','-c','notes','--json')).length,1)
 switchTo('old')
 assert.equal(await count('мандарин'),1)
 assert.equal(await count('апельсин'),0)
 console.log('lexical rollback with delta passed')
}finally{
 await green.close()
 rmSync(root,{recursive:true,force:true})
}
