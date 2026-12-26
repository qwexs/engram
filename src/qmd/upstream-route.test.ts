import {test,expect} from 'bun:test';
import {Database} from 'bun:sqlite';
import {mkdtempSync,writeFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {sdkRoute} from './upstream-route.ts';
import type {QmdContext} from './types.ts';
test('named index remains at one path, refuses missing or stale route and supports rollback',()=>{
  const root=mkdtempSync(tmpdir()+'/route-');
  const path=root+'/example.sqlite', marker=path+'.engram-sdk.json';
  const ctx={selector:{kind:'named',name:'example'},physicalIndex:{path}} as QmdContext;
  const db=new Database(path);
  try {
    db.exec('PRAGMA user_version=1');
    expect(sdkRoute(ctx)).toBeUndefined();
    db.exec('PRAGMA user_version=2');
    expect(()=>sdkRoute(ctx)).toThrow('Missing SDK');
    const config={schema:'engram.qmd.sdk.v1',path,name:'example',paused:true};
    writeFileSync(marker,JSON.stringify(config),{mode:0o600});
    expect(()=>sdkRoute(ctx)).toThrow();
    writeFileSync(marker,JSON.stringify({...config,paused:false}));
    expect(sdkRoute(ctx)).toBe(marker);
    db.exec('PRAGMA user_version=1');
    expect(()=>sdkRoute(ctx)).toThrow();
    rmSync(marker);
    expect(sdkRoute(ctx)).toBeUndefined();
  } finally {db.close();rmSync(root,{recursive:true,force:true})}
});
