import { sdkRoute } from "../src/qmd/upstream-route.ts";
import { createStore, RemoteEmbedder } from '@tobilu/qmd';
import { readFileSync, realpathSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { directReader } from '../src/qmd/bge-reader.ts';
import { startBgeTransport } from '../src/qmd/bge-transport.ts';
import { upstreamExecutor } from '../src/qmd/upstream-executor.ts';
import type { QmdContext } from '../src/qmd/types.ts';
import type { QmdGlobalRegistry } from '../src/qmd/global-registry.ts';
import type { QmdMaintenanceExecutor } from '../src/qmd/maintenance.ts';

const port = 39154;
const embed = 'http://127.0.0.1:' + port + '/v1#baai/bge-m3';
const embedOptions = { dimensions: 1024, apiKeyEnv: 'GREEN_BGE_TOKEN' };
const model = new RemoteEmbedder(embed, embedOptions).modelName;

function check(ctx: QmdContext) {
  const dbPath = ctx.physicalIndex.path;
  const pkg = JSON.parse(readFileSync(join(import.meta.dir,'node_modules/@tobilu/qmd/package.json'),'utf8'));
  if (!sdkRoute(ctx) || pkg.version !== '2.9.0' || realpathSync(dbPath) !== dbPath)
    throw Error('Invalid upstream SDK binding');
  return dbPath;
}
export async function reader(ctx: QmdContext) {
  const store = await createStore({dbPath:check(ctx)});
  try {
    return { sdk: { store: directReader(store,model,process.env.OPENROUTER_API_KEY ?? ''),
      indexKey: ctx.physicalIndex.key, jinaKey: process.env.JINA_API_KEY ?? '' },
      close: () => store.close() };
  } catch (e) { await store.close(); throw e; }
}

// The coordinator already owns the maintenance lease when it calls the executor.
export function writer(registry: QmdGlobalRegistry): QmdMaintenanceExecutor {
  return async (ctx,inv,auth) => {
    const dbPath = check(ctx);
    const plan = JSON.parse(readFileSync(sdkRoute(ctx)!,'utf8'));
    if (plan.dbPath !== dbPath || Object.keys(plan.collections).length !== registry.collections.length ||
      registry.collections.some(c => plan.collections[c.name]?.path !== c.path ||
        plan.collections[c.name]?.pattern !== c.mask)) throw Error('SDK collection manifest drift');
    const transport = inv.operation === 'embed'
      ? await startBgeTransport(process.env.OPENROUTER_API_KEY ?? '',port,undefined,'bulk') : undefined;
    const saved = process.env.GREEN_BGE_TOKEN;
    try {
      if (transport) process.env.GREEN_BGE_TOKEN = transport.token;
      const store = await createStore({ dbPath, config:{collections:plan.collections,models:{embed,embedOptions}} });
      try { return await upstreamExecutor(dbPath,store)(ctx,inv,auth); }
      finally { await store.close(); }
    } finally {
      transport?.close();
      if (saved === undefined) delete process.env.GREEN_BGE_TOKEN;
      else process.env.GREEN_BGE_TOKEN = saved;
    }
  };
}

export async function inspect(ctx: QmdContext) {
  const {Database} = await import('bun:sqlite');
  const db = new Database(check(ctx), {readonly:true});
  try {
    const row = db.query('PRAGMA database_list').get() as {file:string};
    const space = db.query('SELECT model FROM content_vectors LIMIT 1').get() as {model:string}|null;
    if (space?.model !== model || row.file !== ctx.physicalIndex.path ||
        typeof createStore !== 'function' || typeof upstreamExecutor !== 'function')
      throw Error('SDK model or database mismatch');
    return row.file;
  } finally { db.close(); }
}

// DB-only registration: no external config sync, scanning or model requests.
export async function registerCollections(ctx: QmdContext, additions: {name:string;path:string;mask:string}[]) {
  const store = await createStore({dbPath:check(ctx)});
  try {
    for (const c of additions) await store.addCollection(c.name, {path:c.path, pattern:c.mask});
  } finally { await store.close(); }
}
