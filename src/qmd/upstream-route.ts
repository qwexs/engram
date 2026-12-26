import { Database } from 'bun:sqlite';
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import type { QmdContext } from './types.ts';

// Deliberately outside context.ts: the observation plugin and dirty receipts
// keep the exact same named, canonical index identity across engine changes.
export function sdkRoute(ctx: QmdContext): string | undefined {
  if (ctx.selector.kind !== 'named') return;
  const path = ctx.physicalIndex.path;
  const version = () => {
    const db = new Database(path, { readonly: true });
    try { return (db.query('PRAGMA user_version').get() as {user_version:number}).user_version; }
    finally { db.close(); }
  };
  const marker = path + '.engram-sdk.json';
  let raw: string;
  try { raw = readFileSync(marker, 'utf8'); }
  catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
    if (existsSync(path) && version() >= 2) throw Error('Missing SDK marker for upgraded QMD database');
    return;
  }
  const route = JSON.parse(raw);
  if (route.schema !== 'engram.qmd.sdk.v1' || route.name !== ctx.selector.name ||
      version() !== 2 || route.paused !== false || route.path !== path || realpathSync(path) !== path ||
      realpathSync(marker) !== marker || !statSync(path).isFile() ||
      (statSync(marker).mode & 0o022) !== 0 || statSync(marker).uid !== statSync(path).uid)
    throw Error('QMD SDK route paused or invalid');
  return marker;
}
