import { readFileSync, realpathSync, statSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';

export function upstreamPath(name: string, original: string): string | undefined {
  const selector = join(import.meta.dir, '../../.engram-private/qmd-route.json');
  let raw: string;
  try { raw = readFileSync(selector, 'utf8'); }
  catch (e) { if ((e as NodeJS.ErrnoException).code === 'ENOENT') return; throw e; }
  const route = JSON.parse(raw);
  if (route.name !== name) return;
  if (route.paused || route.previous !== original || !isAbsolute(route.path) ||
      route.path === original || realpathSync(route.path) !== route.path || !statSync(route.path).isFile())
    throw Error('QMD route paused or invalid');
  return route.path;
}
