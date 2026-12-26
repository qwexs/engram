import {test, expect} from 'bun:test';
import {directReader} from './bge-reader.ts';

test('port-free reader preserves authorized collections, model and query vector',async()=>{
  const model='remote-openai:'+'a'.repeat(64);
  const calls:unknown[][]=[];
  let embeds=0;
  const r=directReader({dbPath:'fixture',searchLex:async()=>[],internal:{
    async searchVec(...args){calls.push(args);return []}
  }},model,'fixture',async()=>{embeds++;return [1]});
  const options={collection:['a','b'],limit:3,signal:new AbortController().signal};
  await r.searchVector('q',options);
  expect(calls).toEqual([['q',model,3,['a','b'],undefined,[1]]]);
  await expect(r.searchVector('q',{...options,collection:[]})).rejects.toThrow();
  expect(embeds).toBe(1);
});
